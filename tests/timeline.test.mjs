/**
 * 时间压缩线离线单测（T6 验收）：覆盖
 * - bucket 算法边界：周一 / 跨年 W01 / 年初归上年 W53 / 跨月跨年
 * - 懒压缩触发 findPendingCompressions：已结束日/周原料 / 幂等 / L1-L2 隔离 / 配置开关
 * - 压缩执行 compressUnit：产物字段（level/bucket/archiveRef/标题/正文）/ 归档标记 / 跳过分支
 * - 层级链：episodic → 日概要 → 周概要 → 月概要 → 年概要（金字塔逐层再总结）
 * - compressPending 懒压缩入口一次处理多单位
 * 运行：pnpm test（先 build 再 node --test）
 */

import { describe, test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  dayBucket, weekBucket, monthBucket, yearBucket, bucketKey,
  previousBucketKey, bucketRange, bucketBelongsTo,
  findPendingCompressions, TimelineCompressor,
  splitSummaryForRecompression, RECOMPRESS_SEGMENT_INPUT_CHARS, MAX_RECOMPRESS_SEGMENTS,
  RECOMPRESS_MERGE_RECOVERY_BUDGET_SHARE,
  deterministicRecompressionExcerpt,
} from '../lib/timeline.js'
import { MemoryStore, memoryKey } from '../lib/store.js'
import { DEFAULT_CONFIG } from '../lib/config.js'
import { createMemoryTools } from '../lib/tools.js'

/** 内存 mock kv（与 store.test.mjs 同款，写路径可断言） */
class MemoryKv {
  constructor() {
    this.map = new Map()
    this.writes = []
    this.deletes = []
  }
  get(key) { return this.map.get(key) }
  async put(key, value) { this.map.set(key, value); this.writes.push({ key, value }) }
  async delete(key) { const existed = this.map.has(key); this.map.delete(key); this.deletes.push(key); return existed }
  entries() { return this.map.entries() }
  get size() { return this.map.size }
}

// ---------- v0.11.3 概要重压 ----------

describe('recompressUnit：把超预算概要用它自己的正文压回去', () => {
  const WID = 'workspace-a'
  const BIG = 'x'.repeat(9000)
  let store
  let created

  beforeEach(async () => {
    store = new MemoryStore(new MemoryKv())
    const r = await store.remember({
      kind: 'summary', title: '日概要 2026-09-24', body: BIG, tags: ['t'],
      scope: WID, level: 'day', bucket: '2026-09-24',
    })
    created = r.id
  })

  test('超预算 ⇒ 调一次 LLM、走重压模式、update 替换（不是追加）', async () => {
    let calls = 0
    let seen = null
    const summarize = async (input) => { calls += 1; seen = input; return 'y'.repeat(1200) }
    const r = await new TimelineCompressor(store, DEFAULT_CONFIG, summarize).recompressUnit(WID, 'day', '2026-09-24')

    assert.equal(r.skipped, false)
    assert.equal(r.reason, 'recompressed')
    assert.equal(r.beforeChars, BIG.length)
    assert.ok(r.afterChars < r.beforeChars, '确实变小了')
    assert.equal(calls, 1, '只调一次 LLM')
    assert.equal(seen.mode, 'recompress', '★ 必须走重压模式（否则提示词会让它继续铺陈）')
    assert.equal(seen.entries.length, 1, '输入只有现有概要一条')
    assert.equal(seen.entries[0].id, created, '输入就是那条概要本身')
    assert.equal(seen.maxChars, 4000, '缺省用更严的预算')

    const after = store.list(WID, { includeArchive: true }).find((e) => e.id === created)
    assert.equal(after.id, created, '★ update 而非新建（同一条目、同 id）')
    assert.ok(!after.body.includes(BIG), '★ 不是追加：旧正文未被整体保留')
    assert.ok(after.body.includes('重压自 9000 字'), '抬头记录重压前的长度（可回溯）')
    assert.equal(after.revisions?.length, 1, '旧版正文真的进入 revisions（不只是注释里承诺）')
    assert.equal(after.revisions[0].prevBody, BIG, '修订快照保留完整原文')
    assert.equal(after.revisions[0].mode, 'replace')
  })

  test('已在预算内 ⇒ 跳过且**不调 LLM**（不白跑）', async () => {
    let calls = 0
    const summarize = async () => { calls += 1; return 'z' }
    const r = await new TimelineCompressor(store, DEFAULT_CONFIG, summarize)
      .recompressUnit(WID, 'day', '2026-09-24', { maxChars: 100000 })
    assert.equal(r.skipped, true)
    assert.equal(r.reason, 'within-budget')
    assert.equal(calls, 0, '★ 不白跑一次 LLM')
  })

  test('桶里没有概要 ⇒ no-summary（不抛）', async () => {
    const r = await new TimelineCompressor(store, DEFAULT_CONFIG, async () => 'z')
      .recompressUnit(WID, 'week', '2026-W38')
    assert.equal(r.skipped, true)
    assert.equal(r.reason, 'no-summary')
  })

  test('总结产出为空 ⇒ fail loud 抛错且**不落库**（失败不留痕）', async () => {
    await assert.rejects(
      () => new TimelineCompressor(store, DEFAULT_CONFIG, async () => '   ').recompressUnit(WID, 'day', '2026-09-24'),
      /总结产出为空/,
    )
    const after = store.list(WID, { includeArchive: true }).find((e) => e.id === created)
    assert.equal(after.body, BIG, '★ 正文原样：抛错发生在 update 之前')
  })

  // ---------- 2026-11-03 缺陷修复：产出仍超预算时必须 fail-closed ----------
  test('★ 产出仍超预算 ⇒ over-budget 且**正文一字未动**（尸体样本）', async () => {
    // 尸体：LLM「不照做」——prompt 里写了「不超过 4000 字」，它照旧产 9000 字。
    // 修复前的真实行为（两个独立样本）：月概要 20,710→20,973（**变长 263**）、
    // 次日再压 20,973→20,960（只省 13），两次都返回 `recompressed` —— 失败被报成成功。
    const r = await new TimelineCompressor(store, DEFAULT_CONFIG, async () => 'z'.repeat(9000))
      .recompressUnit(WID, 'day', '2026-09-24')

    assert.equal(r.skipped, true, '★ 必须是「跳过」，不能是「已完成」')
    assert.equal(r.reason, 'over-budget')
    assert.equal(r.beforeChars, BIG.length)
    assert.equal(r.afterChars, 9000, '★ afterChars 报**产出长度**：调用方要看得见 LLM 产了多少才能判断下一步')

    const after = store.list(WID, { includeArchive: true }).find((e) => e.id === created)
    assert.equal(after.body, BIG, '★ 正文一字未动：宁可保持原样，也不落盘一份没压下去的「压缩结果」')
  })

  test('反向回归：能压进预算的样本仍报 recompressed（新判据没误伤）', async () => {
    const r = await new TimelineCompressor(store, DEFAULT_CONFIG, async () => 'y'.repeat(3900))
      .recompressUnit(WID, 'day', '2026-09-24')
    assert.equal(r.skipped, false, '3900 < 4000 预算 ⇒ 允许落盘')
    assert.equal(r.reason, 'recompressed')
    const after = store.list(WID, { includeArchive: true }).find((e) => e.id === created)
    assert.ok(after.body.includes('重压自 9000 字'), '正常路径的抬头仍在')
  })
})

// ---------- v0.32.3 · lh-877178a4：自动重做超预算概要的有界分段 ----------

describe('recompressUnit：有界分段、合并与 fail-closed', () => {
  const WID = 'workspace-recompress'
  const BUCKET = '2026-12-19'
  const makeBody = (length) => {
    const pattern = '## 分节\n\n- 保留关键事实、决定、日期、数字、路径与下一步。\n'
    return pattern.repeat(Math.ceil(length / pattern.length)).slice(0, length)
  }
  const seed = async (body) => {
    const kv = new MemoryKv()
    const store = new MemoryStore(kv)
    const title = '日概要 2026-12-19'
    const r = await store.remember({
      kind: 'summary', title, body, tags: ['压缩'], scope: WID, level: 'day', bucket: BUCKET,
    })
    return { kv, store, id: r.id, title }
  }
  const phaseOf = (input) => input.recompressPhase ?? 'single'

  test('★★ 17,336 字超预算概要：快路仍超 ⇒ 分段摘要 ⇒ 合并后 ≤6,000 字，保留同一条目与旧版', async () => {
    const source = makeBody(17_336)
    const { store, id, title } = await seed(source)
    const calls = []
    const segmentOutputs = []
    const summarize = async (input) => {
      calls.push(input)
      if (input.recompressPhase === undefined) return '单'.repeat(input.maxChars + 1000) // 快路如实测一样不达标
      if (input.recompressPhase === 'segment') {
        const part = `段摘要${segmentOutputs.length + 1}：` + '精'.repeat(180)
        segmentOutputs.push(part)
        return part
      }
      if (input.recompressPhase === 'merge') return '最终概要：合并三段并去重。'
      throw new Error('未知阶段')
    }

    const r = await new TimelineCompressor(store, DEFAULT_CONFIG, summarize)
      .recompressUnit(WID, 'day', BUCKET, { maxChars: 6000 })

    const segmentCalls = calls.filter((c) => c.recompressPhase === 'segment')
    assert.equal(calls[0].recompressPhase, undefined, '第一拍必须是整篇快路')
    assert.equal(calls[0].entries[0].id, id)
    assert.equal(calls[0].entries[0].body, source)
    assert.equal(calls[0].maxChars, 6000)
    assert.ok(segmentCalls.length >= 2 && segmentCalls.length <= MAX_RECOMPRESS_SEGMENTS)
    assert.equal(calls.length, segmentCalls.length + 2, '1 快路 + N 分段 + 1 合并；无隐藏重试')
    assert.deepEqual(segmentCalls.map((c) => c.entries[0].body).join(''), source, '分段覆盖原文、不丢不重')
    for (const c of segmentCalls) {
      assert.ok(c.entries[0].body.length <= RECOMPRESS_SEGMENT_INPUT_CHARS)
      assert.equal(c.entries[0].id, `${id}:recompress-input:${calls.indexOf(c)}`, '段输入是临时视图，不改库')
      assert.equal(c.mode, 'recompress')
      assert.ok(c.maxChars > 0 && c.maxChars < 6000)
    }
    const merge = calls.at(-1)
    assert.equal(merge.recompressPhase, 'merge')
    assert.deepEqual(merge.entries.map((e) => e.body), segmentOutputs, '合并只吃各段摘要')
    assert.equal(r.reason, 'recompressed')
    assert.equal(r.skipped, false)
    assert.equal(r.beforeChars, 17_336)
    assert.equal(r.afterChars, r.summary.body.length)
    assert.ok(r.afterChars <= 6000, `完整落库正文必须 ≤6000，实测 ${r.afterChars}`)
    assert.ok(r.afterChars < r.beforeChars)

    const after = store.get(WID, id)
    assert.equal(after.id, id, 'update 同一条目，不新建')
    assert.equal(after.title, title)
    assert.equal(after.kind, 'summary')
    assert.equal(after.level, 'day')
    assert.equal(after.bucket, BUCKET)
    assert.deepEqual(after.tags, ['压缩'])
    assert.equal(after.body, r.summary.body)
    assert.ok(after.body.startsWith('> 时间范围：2026-12-19 · 重压自 17336 字\n\n'))
    assert.ok(after.body.includes('最终概要：合并三段并去重。'))
    assert.equal(after.revisions?.length, 1)
    assert.equal(after.revisions[0].prevBody, source, '修订里保留完整原文')
    assert.match(after.revisions[0].reason, /memory_recompress/)
    assert.equal(store.list(WID, { includeArchive: true }).length, 1, '全过程只在原条目写一次，未落中间副本')
  })

  test('★ 不可分块（无标题/空行/换行的超长连续文本）：字符硬切兜底，仍成功压回预算', async () => {
    const source = '实'.repeat(17_336)
    const parts = splitSummaryForRecompression(source, RECOMPRESS_SEGMENT_INPUT_CHARS)
    assert.deepEqual(parts.map((p) => p.length), [6000, 6000, 5336])
    assert.equal(parts.join(''), source, '硬切不丢不重')

    const { store, id } = await seed(source)
    const calls = []
    const summarize = async (input) => {
      calls.push(input)
      if (input.recompressPhase === undefined) return '超'.repeat(input.maxChars + 500)
      if (input.recompressPhase === 'segment') return '段'.repeat(120)
      return '合并后的短概要'
    }
    const r = await new TimelineCompressor(store, DEFAULT_CONFIG, summarize)
      .recompressUnit(WID, 'day', BUCKET, { maxChars: 6000 })
    assert.equal(r.reason, 'recompressed')
    assert.equal(calls.filter((c) => c.recompressPhase === 'segment').length, 3)
    assert.equal(calls.length, 5)
    assert.ok(store.get(WID, id).body.length <= 6000)
  })

  test('字符硬切的长度边界：整段 body（含包装头）恰好到 maxChars 可以；多一字必须走分段而不是误报成功', async () => {
    const header = '> 时间范围：2026-12-19 · 重压自 17336 字\n\n'
    const fitting = 6000 - header.length
    const exactSeed = await seed(makeBody(17_336))
    let exactCalls = 0
    const exact = await new TimelineCompressor(exactSeed.store, DEFAULT_CONFIG, async (input) => {
      exactCalls += 1
      return '短'.repeat(fitting) // LLM 正文恰好填满扣除包装头后的额度
    }).recompressUnit(WID, 'day', BUCKET, { maxChars: 6000 })
    assert.equal(exact.reason, 'recompressed')
    assert.equal(exactCalls, 1, '完整 body 恰等于上限仍走快路')
    assert.equal(exact.afterChars, 6000)
    assert.equal(exactSeed.store.get(WID, exactSeed.id).body.length, 6000)

    const overSeed = await seed(makeBody(17_336))
    const phases = []
    const over = await new TimelineCompressor(overSeed.store, DEFAULT_CONFIG, async (input) => {
      phases.push(phaseOf(input))
      if (input.recompressPhase === undefined) return '长'.repeat(fitting + 1) // ≤maxChars 的 LLM 原文，但加上头就超
      if (input.recompressPhase === 'segment') return '段摘要'
      return '合并后短概要'
    }).recompressUnit(WID, 'day', BUCKET, { maxChars: 6000 })
    assert.equal(over.reason, 'recompressed')
    assert.deepEqual(phases.slice(0, 2), ['single', 'segment'], 'LLM 原文预算过了，但完整 body 超一字也不接受，自动走分段')
    assert.ok(over.afterChars <= 6000)
    assert.equal(overSeed.store.get(WID, overSeed.id).body, over.summary.body)
  })

  test('纯切分器：极限容量下不把增补平面字符（UTF-16 代理对）拆成两半', () => {
    const source = '😀'.repeat(200) + 'x' + '😀'.repeat(80)
    const parts = splitSummaryForRecompression(source, 101) // 奇数容量：若按 code unit 盲切就会拆对
    assert.equal(parts.join(''), source, '仍然不丢不重')
    assert.ok(parts.every((p) => p.length <= 101))
    assert.ok(parts.every((p) => !/[\uD800-\uDBFF]$/.test(p) && !/^[\uDC00-\uDFFF]/.test(p)), '每段首尾都不是孤立代理项')
  })

  test('确定性节选器：总长≤预算、保留原稿开头+结尾、省略字数诚实且声明非模型重写', () => {
    const section = (i) => `## 第${i}节\n- ` + '事实与数字。'.repeat(25) + '\n\n'
    const draft = Array.from({ length: 20 }, (_, i) => section(i + 1)).join('')
    const budget = 900
    const excerpt = deterministicRecompressionExcerpt(draft, budget)
    assert.notEqual(excerpt, null)
    assert.ok(excerpt.text.length <= budget, `整段含声明必须 ≤${budget}，实测 ${excerpt.text.length}`)
    const noticeEnd = excerpt.text.indexOf('\n\n')
    const gapAt = excerpt.text.indexOf('\n\n……\n\n', noticeEnd)
    assert.ok(noticeEnd > 0 && gapAt > noticeEnd)
    const notice = excerpt.text.slice(0, noticeEnd)
    const head = excerpt.text.slice(noticeEnd + 2, gapAt)
    const tail = excerpt.text.slice(gapAt + '\n\n……\n\n'.length)
    assert.match(notice, /^> 长度保底节选（非模型重写）：/)
    const omitted = Number(/省略其余 (\d+) 字/.exec(notice)?.[1])
    assert.equal(omitted, excerpt.omittedChars)
    assert.equal(draft.startsWith(head), true, '开头片段必须逐字来自原稿')
    assert.equal(draft.endsWith(tail), true, '结尾片段必须逐字来自原稿')
    assert.equal(head.length + tail.length, excerpt.keptChars)
    assert.equal(excerpt.keptChars + excerpt.omittedChars, draft.length, '未保留的字符全部计入省略数')
    assert.ok(head.endsWith('。'), '优先停在完整段落/句末，而非半个词')
    assert.equal(deterministicRecompressionExcerpt(draft, draft.length).omittedChars, 0, '预算内原样返回')
    assert.equal(deterministicRecompressionExcerpt(draft, 1), null, '连声明都容不下时拒绝而不是无声截断')
  })

  test('确定性节选器：连续增补平面字符被硬切时也不产生孤立代理项', () => {
    const draft = '😀'.repeat(500)
    const excerpt = deterministicRecompressionExcerpt(draft, 300)
    assert.notEqual(excerpt, null)
    assert.ok(excerpt.text.length <= 300)
    const noticeEnd = excerpt.text.indexOf('\n\n')
    const gap = '\n\n……\n\n'
    const gapAt = excerpt.text.indexOf(gap, noticeEnd)
    const head = excerpt.text.slice(noticeEnd + 2, gapAt)
    const tail = excerpt.text.slice(gapAt + gap.length)
    assert.ok(head.length > 0 && tail.length > 0)
    const lastHead = head.charCodeAt(head.length - 1)
    const firstTail = tail.charCodeAt(0)
    assert.equal(lastHead >= 0xd800 && lastHead <= 0xdbff, false, '开头不能以孤立高代理项结尾')
    assert.equal(firstTail >= 0xdc00 && firstTail <= 0xdfff, false, '结尾不能以孤立低代理项开头')
    assert.equal(excerpt.keptChars + excerpt.omittedChars, draft.length)
  })

  test('★★ 两次模型合并仍超长：确定性节选最短合并稿的开头+结尾并显式标注非模型重写，完整旧文入修订', async () => {
    const source = makeBody(17_336)
    const { store, id } = await seed(source)
    let segmentCalls = 0
    let mergeCalls = 0
    const summarize = async (input) => {
      if (input.recompressPhase === undefined) return '单'.repeat(input.maxChars + 1000)
      if (input.recompressPhase === 'segment') {
        segmentCalls += 1
        return '段摘要'.repeat(30)
      }
      mergeCalls += 1
      // 两次都超过 maxChars 6000：第二次甚至更长。只能拿较短的完整模型稿做有标记的确定性节选。
      return mergeCalls === 1 ? '甲'.repeat(6500) : '乙'.repeat(8000)
    }
    const r = await new TimelineCompressor(store, DEFAULT_CONFIG, summarize)
      .recompressUnit(WID, 'day', BUCKET, { maxChars: 6000 })
    assert.equal(r.skipped, false)
    assert.equal(r.reason, 'recompressed-excerpt', '成功也必须是单独原因，不能冒充模型重压成功')
    assert.equal(r.beforeChars, 17_336)
    assert.ok(segmentCalls >= 2)
    assert.equal(mergeCalls, 2, '首次合并超界后只做一次收紧重试，不递归')
    assert.ok(r.afterChars <= 6000, `完整落库正文必须 ≤6000，实测 ${r.afterChars}`)
    const after = store.get(WID, id)
    assert.equal(after.body.length, r.afterChars)
    assert.ok(after.body.startsWith('> 时间范围：2026-12-19 · 重压自 17336 字\n\n'))
    assert.match(after.body, /长度保底节选（非模型重写）：合并稿仍超预算/, '必须对人明示不是模型重写')
    assert.ok(after.body.includes('……'), '首尾之间保留可见缺口')
    assert.ok(after.body.includes('甲'), '取两份超长稿中较短的第一份')
    assert.equal(after.body.includes('乙'), false, '较长第二份不因为更新就覆盖更短候选')
    assert.equal(after.revisions?.length, 1)
    assert.equal(after.revisions[0].prevBody, source, '完整旧概要仍可回溯')
    assert.match(after.revisions[0].reason, /memory_recompress/)
    assert.match(after.revisions[0].reason, /确定性节选保底/)
    assert.equal(store.list(WID, { includeArchive: true }).length, 1, '没有中间摘要落库')
  })

  test('★★ 预算连保底声明都容不下：over-budget fail-closed，原文/修订一字不动', async () => {
    const source = makeBody(17_336)
    const { store, id } = await seed(source)
    const header = '> 时间范围：2026-12-19 · 重压自 17336 字\n\n'
    let mergeCalls = 0
    const summarize = async (input) => {
      if (input.recompressPhase === undefined) return '单'.repeat(input.maxChars + 1000)
      if (input.recompressPhase === 'segment') return '段摘要'
      mergeCalls += 1
      return '长'.repeat(6500)
    }
    const r = await new TimelineCompressor(store, DEFAULT_CONFIG, summarize)
      .recompressUnit(WID, 'day', BUCKET, { maxChars: header.length + 60 })
    assert.equal(r.skipped, true)
    assert.equal(r.reason, 'over-budget')
    assert.equal(r.beforeChars, 17_336)
    assert.equal(r.afterChars, 6500)
    assert.equal(mergeCalls, 2)
    const after = store.get(WID, id)
    assert.equal(after.body, source, '正文连一个字符都没变')
    assert.equal(after.revisions, undefined, '失败不留修订')
    assert.equal(store.list(WID, { includeArchive: true }).length, 1, '没有中间摘要落库')
  })

  test('工具回执：确定性保底成功不得渲染成模型重压成功，且与普通成功可区分', async () => {
    const store = new MemoryStore(new MemoryKv())
    let seen
    const tools = createMemoryTools({
      store,
      recompress: async (input) => {
        seen = input
        return { beforeChars: 20156, afterChars: 14967, skipped: false, note: 'recompressed-excerpt' }
      },
    })
    const tool = tools.find((t) => t.name === 'memory_recompress')
    assert.ok(tool !== undefined)
    const fallbackValue = await tool.execute({ id: 'summary-id', maxChars: 15000 }, {})
    assert.deepEqual(seen, { summaryId: 'summary-id', maxChars: 15000 })
    const fallbackText = tool.output.render({}, fallbackValue)[0].text
    assert.match(fallbackText, /已保底缩短（确定性节选，非模型重写）/)
    assert.match(fallbackText, /省略中间/)
    assert.match(fallbackText, /完整旧概要仍在 revisions/)
    assert.equal(fallbackText.includes('已重压：'), false, '不得冒充模型重压成功')

    const normalText = tool.output.render({}, {
      beforeChars: 18726, afterChars: 5682, skipped: false, note: 'recompressed',
    })[0].text
    assert.match(normalText, /^已重压：/)
  })

  test('★★ 首次合并超界 → 同一批段摘要收紧到 70% 只再试一次；第二次达标则正常整体替换', async () => {
    const source = makeBody(17_336)
    const { store, id } = await seed(source)
    const merges = []
    const summarize = async (input) => {
      if (input.recompressPhase === undefined) return '单'.repeat(input.maxChars + 1000)
      if (input.recompressPhase === 'segment') return '段摘要'.repeat(30)
      merges.push(input.maxChars)
      if (merges.length === 1) return '超'.repeat(6100)
      return '收紧后合格的最终概要。'
    }
    const r = await new TimelineCompressor(store, DEFAULT_CONFIG, summarize)
      .recompressUnit(WID, 'day', BUCKET, { maxChars: 6000 })
    const contentBudget = 6000 - '> 时间范围：2026-12-19 · 重压自 17336 字\n\n'.length
    assert.equal(r.reason, 'recompressed')
    assert.equal(r.skipped, false)
    assert.deepEqual(merges, [
      Math.floor(contentBudget * 0.95),
      Math.floor(contentBudget * RECOMPRESS_MERGE_RECOVERY_BUDGET_SHARE),
    ], '先 95%，仅超界时收紧到 70%；不是无限重试或原参数重抽')
    const after = store.get(WID, id)
    assert.ok(after.body.endsWith('收紧后合格的最终概要。'))
    assert.ok(after.body.length <= 6000)
    assert.equal(after.revisions?.length, 1)
    assert.equal(after.revisions?.[0].prevBody, source)
  })

  test('首次合并恰好合格 / 收紧重试无更小空间：不触发无意义重试', async () => {
    const { store } = await seed(makeBody(17_336))
    let mergeCalls = 0
    const r = await new TimelineCompressor(store, DEFAULT_CONFIG, async (input) => {
      if (input.recompressPhase === undefined) return '单'.repeat(input.maxChars + 100)
      if (input.recompressPhase === 'segment') return '段摘要'
      mergeCalls += 1
      return '刚'.repeat(input.maxChars)
    }).recompressUnit(WID, 'day', BUCKET, { maxChars: 6000 })
    assert.equal(r.reason, 'recompressed')
    assert.equal(mergeCalls, 1, '首次恰好压线合格就不重试')
  })

  test('★★ 分段途中他方并发改动（即使改成同长度）：raced，立即让位且不再合并/覆盖', async () => {
    const source = makeBody(17_336)
    const { store, id } = await seed(source)
    const external = '外'.repeat(source.length)
    let calls = 0
    const summarize = async (input) => {
      calls += 1
      if (input.recompressPhase === undefined) return '单'.repeat(input.maxChars + 1000)
      assert.equal(input.recompressPhase, 'segment')
      // 模拟另一进程/实例在这次 LLM 往返期间直接改了同一条目：长度恰与原文相同。
      await store.update(WID, id, { body: external })
      return '这一段本来可以用了'
    }
    const r = await new TimelineCompressor(store, DEFAULT_CONFIG, summarize)
      .recompressUnit(WID, 'day', BUCKET, { maxChars: 6000 })
    assert.equal(r.skipped, true)
    assert.equal(r.reason, 'raced')
    assert.equal(r.summary.id, id)
    assert.equal(r.afterChars, external.length)
    assert.equal(calls, 2, '第一段返回后立刻发现改动 ⇒ 不调剩余分段、不调合并')
    assert.equal(store.get(WID, id).body, external, '他方改动保留；旧重压结果不覆盖')
    assert.equal(store.get(WID, id).revisions, undefined, '重压器自己未写入任何修订')
  })

  test('★ 合并调用期间并发改动：最后一个 await 后仍复核 raced，不写回已过时的结果', async () => {
    const source = makeBody(17_336)
    const { store, id } = await seed(source)
    const external = '另'.repeat(source.length)
    let segmentCalls = 0
    let mergeCalls = 0
    const summarize = async (input) => {
      if (input.recompressPhase === undefined) return '单'.repeat(input.maxChars + 1000)
      if (input.recompressPhase === 'segment') {
        segmentCalls += 1
        return '段摘要'
      }
      mergeCalls += 1
      await store.update(WID, id, { body: external })
      return '本来合格的合并结果'
    }
    const r = await new TimelineCompressor(store, DEFAULT_CONFIG, summarize)
      .recompressUnit(WID, 'day', BUCKET, { maxChars: 6000 })
    assert.equal(r.reason, 'raced')
    assert.ok(segmentCalls >= 2)
    assert.equal(mergeCalls, 1)
    assert.equal(store.get(WID, id).body, external)
    assert.equal(store.get(WID, id).revisions, undefined)
  })

  test('预算容不下包装头或切片超上界：not-compressible，不调用分段、不写库', async () => {
    const source = '超'.repeat(17_336)
    const a = await seed(source)
    let callsA = 0
    const tiny = await new TimelineCompressor(a.store, DEFAULT_CONFIG, async () => { callsA += 1; return '小' })
      .recompressUnit(WID, 'day', BUCKET, { maxChars: 8 })
    assert.equal(tiny.skipped, true)
    assert.equal(tiny.reason, 'not-compressible')
    assert.equal(callsA, 0, '连包装头都放不下，不白跑 LLM')
    assert.equal(a.store.get(WID, a.id).body, source)

    // 超过最多段数：只在快路尝试一次，随后拒绝，不无限分片/重试。
    const huge = '超'.repeat(RECOMPRESS_SEGMENT_INPUT_CHARS * MAX_RECOMPRESS_SEGMENTS + 1)
    const b = await seed(huge)
    let callsB = 0
    const tooMany = await new TimelineCompressor(b.store, DEFAULT_CONFIG, async (input) => {
      callsB += 1
      return '长'.repeat(input.maxChars + 1000)
    }).recompressUnit(WID, 'day', BUCKET, { maxChars: 6000 })
    assert.equal(tooMany.skipped, true)
    assert.equal(tooMany.reason, 'not-compressible')
    assert.equal(callsB, 1, '超过 24 段上界：只走过快路那一次')
    assert.equal(b.store.get(WID, b.id).body, huge, '原文未动')
  })
})

/** 直接构造 Entry 对象（createdAt/bucket 可控，绕过 remember 的 now 戳） */
function entry(overrides = {}) {
  const base = {
    id: randomUUID(),
    kind: 'episodic',
    title: '情景条目',
    body: '正文内容',
    tags: [],
    scope: 'workspace-a',
    createdAt: '2026-08-05T00:00:00.000Z',
    updatedAt: '2026-08-05T00:00:00.000Z',
    accessedAt: '2026-08-05T00:00:00.000Z',
    level: 'day',
    bucket: '2026-08-05',
    archived: false,
  }
  return { ...base, ...overrides }
}

/** 建 store + 注入若干条目，返回 { kv, store, ids } */
function seeded(entries) {
  const kv = new MemoryKv()
  const store = new MemoryStore(kv)
  for (const e of entries) {
    kv.map.set(memoryKey(e.scope, e.kind, e.id), { ...e })
  }
  return { kv, store }
}

/** fake 总结：捕获入参并返回固定文本 */
function fakeSummarize(captured) {
  return async (input) => {
    captured.push(input)
    return `这是${input.level}概要正文`
  }
}

// 固定时刻：2026-08-14（周五，W33；上月 2026-07；去年 2025）
const NOW = new Date(2026, 7, 14)

describe('时间桶算法（本地时区）', () => {
  test('day：YYYY-MM-DD 本地日期', () => {
    assert.equal(dayBucket(new Date(2026, 7, 14)), '2026-08-14')
    assert.equal(dayBucket(new Date(2026, 0, 1)), '2026-01-01')
  })

  test('week：周一为一周起点，同周桶键一致', () => {
    assert.equal(weekBucket(new Date(2026, 7, 10)), '2026-W33') // 周一
    assert.equal(weekBucket(new Date(2026, 7, 14)), '2026-W33') // 周五
    assert.equal(weekBucket(new Date(2026, 7, 16)), '2026-W33') // 周日
    assert.equal(weekBucket(new Date(2026, 7, 17)), '2026-W34') // 下周一
  })

  test('week 跨年：12 月末归次年 W01', () => {
    assert.equal(weekBucket(new Date(2024, 11, 30)), '2025-W01') // 2024-12-30 周一
    assert.equal(weekBucket(new Date(2026, 11, 28)), '2026-W53') // 2026-12-28 周一
  })

  test('week 年初：1 月初可能归上年 W53', () => {
    assert.equal(weekBucket(new Date(2021, 0, 1)), '2020-W53') // 2021-01-01 周五
    assert.equal(weekBucket(new Date(2026, 0, 1)), '2026-W01') // 2026-01-01 周四
  })

  test('month / year：YYYY-MM / YYYY', () => {
    assert.equal(monthBucket(new Date(2026, 7, 14)), '2026-08')
    assert.equal(monthBucket(new Date(2026, 0, 31)), '2026-01')
    assert.equal(yearBucket(new Date(2026, 7, 14)), '2026')
  })

  test('bucketKey：按层级统一入口', () => {
    const d = new Date(2026, 7, 14)
    assert.equal(bucketKey('day', d), '2026-08-14')
    assert.equal(bucketKey('week', d), '2026-W33')
    assert.equal(bucketKey('month', d), '2026-08')
    assert.equal(bucketKey('year', d), '2026')
  })
})

describe('previousBucketKey 上一自然单位', () => {
  test('day：前一天，跨月/跨年自动进位', () => {
    assert.equal(previousBucketKey('day', new Date(2026, 7, 14)), '2026-08-13')
    assert.equal(previousBucketKey('day', new Date(2026, 7, 1)), '2026-07-31')
    assert.equal(previousBucketKey('day', new Date(2026, 0, 1)), '2025-12-31')
  })

  test('week：前一周（同星期几），跨年正确', () => {
    assert.equal(previousBucketKey('week', new Date(2026, 7, 14)), '2026-W32')
    assert.equal(previousBucketKey('week', new Date(2026, 0, 1)), '2025-W52') // 2026-01-01 周四 → 2025-12-25 周四
  })

  test('month：上一月，跨年正确', () => {
    assert.equal(previousBucketKey('month', new Date(2026, 7, 14)), '2026-07')
    assert.equal(previousBucketKey('month', new Date(2026, 0, 15)), '2025-12')
  })

  test('year：上一年', () => {
    assert.equal(previousBucketKey('year', new Date(2026, 7, 14)), '2025')
  })
})

describe('bucketRange 时间范围', () => {
  test('day：当天 00:00 ~ 次日 00:00', () => {
    const r = bucketRange('day', '2026-08-14')
    assert.deepEqual(r.start, new Date(2026, 7, 14))
    assert.deepEqual(r.end, new Date(2026, 7, 15))
    assert.equal(r.label, '2026-08-14')
  })

  test('week：周一起点；W01 可跨年（2026-W01 从 2025-12-29 开始）', () => {
    const r = bucketRange('week', '2026-W01')
    assert.deepEqual(r.start, new Date(2025, 11, 29))
    assert.deepEqual(r.end, new Date(2026, 0, 5))
    assert.equal(r.label, '2026-W01（2025-12-29 ~ 2026-01-04）')
  })

  test('month：1 号 ~ 下月 1 号（跨年与大小月）', () => {
    const r1 = bucketRange('month', '2026-02')
    assert.deepEqual(r1.start, new Date(2026, 1, 1))
    assert.deepEqual(r1.end, new Date(2026, 2, 1))
    assert.equal(r1.label, '2026-02（2026-02-01 ~ 2026-02-28）')
    const r2 = bucketRange('month', '2025-12')
    assert.deepEqual(r2.end, new Date(2026, 0, 1))
  })

  test('year：1 月 1 日 ~ 次年 1 月 1 日', () => {
    const r = bucketRange('year', '2026')
    assert.deepEqual(r.start, new Date(2026, 0, 1))
    assert.deepEqual(r.end, new Date(2027, 0, 1))
    assert.equal(r.label, '2026（2026-01-01 ~ 2026-12-31）')
  })

  test('非法桶键 fail loud', () => {
    assert.throws(() => bucketRange('week', '2026-08'), /非法周桶键/)
    assert.throws(() => bucketRange('month', '2026'), /非法月桶键/)
    assert.throws(() => bucketRange('year', '26'), /非法年桶键/)
  })
})

describe('bucketBelongsTo 上下级归属', () => {
  test('日桶属于其所在周', () => {
    assert.equal(bucketBelongsTo('day', '2026-08-10', 'week', '2026-W33'), true) // 周一
    assert.equal(bucketBelongsTo('day', '2026-08-16', 'week', '2026-W33'), true) // 周日
    assert.equal(bucketBelongsTo('day', '2026-08-17', 'week', '2026-W33'), false) // 下周一
  })

  test('周桶属于其起点所在月（跨月周归入开始的月）', () => {
    assert.equal(bucketBelongsTo('week', '2026-W32', 'month', '2026-08'), true) // 周一 08-03
    assert.equal(bucketBelongsTo('week', '2026-W31', 'month', '2026-08'), false) // 周一 07-27
    assert.equal(bucketBelongsTo('week', '2025-W01', 'month', '2025-12'), false) // 周一 2024-12-29
  })

  test('月桶属于其所在年', () => {
    assert.equal(bucketBelongsTo('month', '2026-08', 'year', '2026'), true)
    assert.equal(bucketBelongsTo('month', '2025-12', 'year', '2026'), false)
  })
})

describe('findPendingCompressions 懒压缩触发', () => {
  test('已结束日有未压缩 episodic → 待压缩 day；今天不动', () => {
    const { store } = seeded([
      entry({ id: 'a', bucket: '2026-08-05' }),
      entry({ id: 'b', bucket: '2026-08-06' }),
      entry({ id: 'c', bucket: '2026-08-14' }), // 今天，未结束
    ])
    const pending = findPendingCompressions(store.list('workspace-a', { includeArchive: true }), DEFAULT_CONFIG, NOW)
    assert.deepEqual(pending, [
      { level: 'day', bucket: '2026-08-05' },
      { level: 'day', bucket: '2026-08-06' },
    ])
  })

  test('上周有未压缩 day 概要 → 待压缩 week', () => {
    const { store } = seeded([
      entry({ id: 'd1', kind: 'summary', level: 'day', bucket: '2026-08-05', title: '日概要 2026-08-05' }), // W32
      entry({ id: 'd2', kind: 'summary', level: 'day', bucket: '2026-08-14', title: '日概要 2026-08-14' }), // 本周 W33
    ])
    const pending = findPendingCompressions(store.list('workspace-a', { includeArchive: true }), DEFAULT_CONFIG, NOW)
    assert.deepEqual(pending, [{ level: 'week', bucket: '2026-W32' }])
  })

  test('上一自然月有未压缩 week 概要 → 待压缩 month', () => {
    const { store } = seeded([
      entry({ id: 'w', kind: 'summary', level: 'week', bucket: '2026-W30', title: '周概要 2026-W30' }), // 周一 07-20 ∈ 7 月
    ])
    const pending = findPendingCompressions(store.list('workspace-a', { includeArchive: true }), DEFAULT_CONFIG, NOW)
    assert.deepEqual(pending, [{ level: 'month', bucket: '2026-07' }])
  })

  test('上一年有未压缩 month 概要 → 待压缩 year', () => {
    const { store } = seeded([
      entry({ id: 'm', kind: 'summary', level: 'month', bucket: '2025-06', title: '月概要 2025-06' }),
    ])
    const pending = findPendingCompressions(store.list('workspace-a', { includeArchive: true }), DEFAULT_CONFIG, NOW)
    assert.deepEqual(pending, [{ level: 'year', bucket: '2025' }])
  })

  test('L1 fact / L2 knowledge 永不参与压缩', () => {
    const { store } = seeded([
      entry({ id: 'f', kind: 'fact', key: 'k1', bucket: '2026-08-05' }),
      entry({ id: 'k', kind: 'knowledge', bucket: '2026-08-05' }),
    ])
    const pending = findPendingCompressions(store.list('workspace-a', { includeArchive: true }), DEFAULT_CONFIG, NOW)
    assert.deepEqual(pending, [])
  })

  test('目标桶已有同层级概要 → 幂等不重复（链完整则无事可做）', () => {
    const { store } = seeded([
      entry({ id: 'a', bucket: '2026-08-05' }),
      entry({ id: 'd', kind: 'summary', level: 'day', bucket: '2026-08-05', title: '日概要 2026-08-05' }),
      entry({ id: 'w', kind: 'summary', level: 'week', bucket: '2026-W32', title: '周概要 2026-W32' }),
    ])
    const pending = findPendingCompressions(store.list('workspace-a', { includeArchive: true }), DEFAULT_CONFIG, NOW)
    assert.deepEqual(pending, [])
  })

  test('已归档原料不再触发', () => {
    const { store } = seeded([
      entry({ id: 'a', bucket: '2026-08-05', archived: true }),
    ])
    const pending = findPendingCompressions(store.list('workspace-a', { includeArchive: true }), DEFAULT_CONFIG, NOW)
    assert.deepEqual(pending, [])
  })

  test('timeline 开关关闭的层级不触发', () => {
    const { store } = seeded([entry({ id: 'a', bucket: '2026-08-05' })])
    const config = {
      ...DEFAULT_CONFIG,
      timeline: { ...DEFAULT_CONFIG.timeline, day: false },
    }
    const pending = findPendingCompressions(store.list('workspace-a', { includeArchive: true }), config, NOW)
    assert.deepEqual(pending, [])
  })

  test('多个层级同时待压缩（周+月+年；同日已有日概要则 day 幂等跳过）', () => {
    const { store } = seeded([
      entry({ id: 'a', bucket: '2026-08-05' }),
      entry({ id: 'd', kind: 'summary', level: 'day', bucket: '2026-08-05', title: '日概要 2026-08-05' }),
      entry({ id: 'w', kind: 'summary', level: 'week', bucket: '2026-W30', title: '周概要 2026-W30' }),
      entry({ id: 'm', kind: 'summary', level: 'month', bucket: '2025-06', title: '月概要 2025-06' }),
    ])
    const pending = findPendingCompressions(store.list('workspace-a', { includeArchive: true }), DEFAULT_CONFIG, NOW)
    assert.deepEqual(pending, [
      { level: 'week', bucket: '2026-W32' },
      { level: 'month', bucket: '2026-07' },
      { level: 'year', bucket: '2025' },
    ])
  })
})

describe('TimelineCompressor.compressUnit 压缩执行', () => {
  let kv
  let store
  let captured

  beforeEach(() => {
    kv = new MemoryKv()
    store = new MemoryStore(kv)
    captured = []
  })

  function compressor(config = DEFAULT_CONFIG) {
    return new TimelineCompressor(store, config, fakeSummarize(captured))
  }

  test('日压缩：产物字段完整 + 原料归档 + archiveRef 引用', async () => {
    const ids = ['a', 'b']
    for (const id of ids) {
      kv.map.set(memoryKey('workspace-a', 'episodic', id), entry({ id, bucket: '2026-08-05' }))
    }
    // 无关条目：其他日 + fact + knowledge 不应成为原料
    kv.map.set(memoryKey('workspace-a', 'episodic', 'c'), entry({ id: 'c', bucket: '2026-08-14' }))
    kv.map.set(memoryKey('workspace-a', 'fact', 'f'), entry({ id: 'f', kind: 'fact', key: 'k1', bucket: '2026-08-05' }))
    kv.map.set(memoryKey('workspace-a', 'knowledge', 'k'), entry({ id: 'k', kind: 'knowledge', bucket: '2026-08-05' }))

    const result = await compressor().compressUnit('workspace-a', 'day', '2026-08-05')

    assert.equal(result.skipped, false)
    assert.equal(result.reason, 'compressed')
    assert.deepEqual(result.archivedIds, ['a', 'b'])
    assert.ok(result.summary)

    // 总结入参：原料只含 episodic 两条
    assert.equal(captured.length, 1)
    assert.equal(captured[0].level, 'day')
    assert.equal(captured[0].bucket, '2026-08-05')
    assert.equal(captured[0].entries.length, 2)
    assert.equal(captured[0].range.label, '2026-08-05')
    assert.equal(captured[0].weeklyTemplate, '')

    // summary 条目字段
    const summary = store.get('workspace-a', result.summary.id)
    assert.equal(summary.kind, 'summary')
    assert.equal(summary.level, 'day')
    assert.equal(summary.bucket, '2026-08-05')
    assert.deepEqual(summary.archiveRef, ['a', 'b'])
    assert.ok(summary.title.includes('日概要'))
    assert.ok(summary.title.includes('2026-08-05'))
    assert.ok(summary.body.includes('来源 2 条'))
    assert.ok(summary.body.includes('这是day概要正文'))
    assert.equal(summary.archived, false)

    // 原料冷归档：archived=true 且保留（includeArchive 可见），活跃检索不可见
    for (const id of ['a', 'b']) {
      const e = store.get('workspace-a', id)
      assert.equal(e.archived, true)
      // v0.21.0：因果记入 archival，且压缩归档的类型是 `merged`（内容换进概要，**不是被否定**）
      assert.match(e.archivedReason, /已压缩入概要/)
      assert.equal(e.archivedReasonType, 'merged', '压缩归档必须标 merged——标 refuted 会让引用方误撤')
    }
    // fact/knowledge 不参与压缩，仍在活跃列表（集合比较，顺序无关）
    assert.deepEqual(
      store.list('workspace-a').map((e) => e.id).sort(),
      [result.summary.id, 'c', 'f', 'k'].sort(),
    )
    assert.deepEqual(
      store.list('workspace-a', { includeArchive: true }).map((e) => e.id).sort(),
      [result.summary.id, 'a', 'b', 'c', 'f', 'k'].sort(),
    )
  })

  test('周压缩链：原料为上周 day 概要，产物归档 day 概要', async () => {
    kv.map.set(memoryKey('workspace-a', 'summary', 'd1'), entry({
      id: 'd1', kind: 'summary', level: 'day', bucket: '2026-08-05', title: '日概要 2026-08-05',
    }))
    kv.map.set(memoryKey('workspace-a', 'summary', 'd2'), entry({
      id: 'd2', kind: 'summary', level: 'day', bucket: '2026-08-06', title: '日概要 2026-08-06',
    }))
    kv.map.set(memoryKey('workspace-a', 'summary', 'd3'), entry({
      id: 'd3', kind: 'summary', level: 'day', bucket: '2026-08-14', title: '日概要 2026-08-14', // 本周，不在上周
    }))

    const result = await compressor().compressUnit('workspace-a', 'week', '2026-W32')

    assert.equal(result.reason, 'compressed')
    assert.deepEqual(result.archivedIds, ['d1', 'd2'])
    assert.equal(captured[0].level, 'week')
    assert.equal(captured[0].entries.length, 2)
    const summary = store.get('workspace-a', result.summary.id)
    assert.equal(summary.level, 'week')
    assert.equal(summary.bucket, '2026-W32')
    assert.deepEqual(summary.archiveRef, ['d1', 'd2'])
    assert.equal(store.get('workspace-a', 'd1').archived, true)
    assert.equal(store.get('workspace-a', 'd3').archived, false) // 本周概要不动
  })

  test('无原料 → 跳过 no-sources', async () => {
    kv.map.set(memoryKey('workspace-a', 'episodic', 'c'), entry({ id: 'c', bucket: '2026-08-14' }))
    const result = await compressor().compressUnit('workspace-a', 'week', '2026-W30')
    assert.equal(result.skipped, true)
    assert.equal(result.reason, 'no-sources')
    assert.equal(result.summary, null)
    assert.deepEqual(result.archivedIds, [])
    assert.equal(captured.length, 0)
  })

  test('目标桶已有概要 → 幂等 already-summarized（不重复压缩）', async () => {
    kv.map.set(memoryKey('workspace-a', 'episodic', 'a'), entry({ id: 'a', bucket: '2026-08-05' }))
    kv.map.set(memoryKey('workspace-a', 'summary', 's'), entry({
      id: 's', kind: 'summary', level: 'week', bucket: '2026-W32', title: '周概要 2026-W32',
    }))
    const result = await compressor().compressUnit('workspace-a', 'week', '2026-W32')
    assert.equal(result.skipped, true)
    assert.equal(result.reason, 'already-summarized')
    assert.equal(captured.length, 0)
  })

  test('月压缩链：原料为上月 week 概要，产物归档 week 概要', async () => {
    kv.map.set(memoryKey('workspace-a', 'summary', 'w1'), entry({
      id: 'w1', kind: 'summary', level: 'week', bucket: '2026-W30', title: '周概要 2026-W30',
    }))
    kv.map.set(memoryKey('workspace-a', 'summary', 'w2'), entry({
      id: 'w2', kind: 'summary', level: 'week', bucket: '2026-W31', title: '周概要 2026-W31',
    }))
    kv.map.set(memoryKey('workspace-a', 'summary', 'w3'), entry({
      id: 'w3', kind: 'summary', level: 'week', bucket: '2026-W32', title: '周概要 2026-W32', // 本周，不在上月
    }))

    const result = await compressor().compressUnit('workspace-a', 'month', '2026-07')

    assert.equal(result.reason, 'compressed')
    assert.deepEqual(result.archivedIds, ['w1', 'w2'])
    assert.equal(captured[0].level, 'month')
    assert.equal(captured[0].entries.length, 2)
    const summary = store.get('workspace-a', result.summary.id)
    assert.equal(summary.level, 'month')
    assert.equal(summary.bucket, '2026-07')
    assert.deepEqual(summary.archiveRef, ['w1', 'w2'])
    assert.equal(store.get('workspace-a', 'w1').archived, true)
    assert.equal(store.get('workspace-a', 'w3').archived, false) // 本周概要不动
  })

  test('年压缩链：原料为去年 month 概要', async () => {
    kv.map.set(memoryKey('workspace-a', 'summary', 'm1'), entry({
      id: 'm1', kind: 'summary', level: 'month', bucket: '2025-06', title: '月概要 2025-06',
    }))
    kv.map.set(memoryKey('workspace-a', 'summary', 'm2'), entry({
      id: 'm2', kind: 'summary', level: 'month', bucket: '2026-01', title: '月概要 2026-01', // 今年
    }))

    const result = await compressor().compressUnit('workspace-a', 'year', '2025')

    assert.equal(result.reason, 'compressed')
    assert.deepEqual(result.archivedIds, ['m1'])
    const summary = store.get('workspace-a', result.summary.id)
    assert.equal(summary.level, 'year')
    assert.equal(summary.bucket, '2025')
    assert.deepEqual(summary.archiveRef, ['m1'])
    assert.ok(summary.title.includes('年概要'))
    assert.equal(store.get('workspace-a', 'm2').archived, false)
  })

  test('weeklyTemplate 从配置透传进总结入参', async () => {
    kv.map.set(memoryKey('workspace-a', 'summary', 'd'), entry({ id: 'd', kind: 'summary', level: 'day', bucket: '2026-08-05', title: '日概要 2026-08-05' }))
    const config = { ...DEFAULT_CONFIG, weeklyTemplate: '总结本周进展与数据，如有未完成事项请单列' }
    await compressor(config).compressUnit('workspace-a', 'week', '2026-W32')
    assert.equal(captured[0].weeklyTemplate, '总结本周进展与数据，如有未完成事项请单列')
  })

  test('总结产出为空 → fail loud 抛错且不落库', async () => {
    kv.map.set(memoryKey('workspace-a', 'summary', 'd'), entry({ id: 'd', kind: 'summary', level: 'day', bucket: '2026-08-05', title: '日概要 2026-08-05' }))
    const c = new TimelineCompressor(store, DEFAULT_CONFIG, async () => '   ')
    await assert.rejects(() => c.compressUnit('workspace-a', 'week', '2026-W32'), /总结产出为空/)
    assert.equal(kv.size, 1) // 未新增 summary
    assert.equal(store.get('workspace-a', 'd').archived, false) // 原料未归档
  })
})

describe('TimelineCompressor.compressPending 懒压缩入口', () => {
  test('一次处理全部待压缩单位（日+周+月+年），链式产物齐备', async () => {
    const kv = new MemoryKv()
    const store = new MemoryStore(kv)
    const captured = []
    const seed = [
      entry({ id: 'a', bucket: '2026-08-05' }),
      entry({ id: 'w', kind: 'summary', level: 'week', bucket: '2026-W30', title: '周概要 2026-W30' }),
      entry({ id: 'm', kind: 'summary', level: 'month', bucket: '2025-06', title: '月概要 2025-06' }),
    ]
    for (const e of seed) kv.map.set(memoryKey('workspace-a', e.kind, e.id), e)

    const c = new TimelineCompressor(store, DEFAULT_CONFIG, fakeSummarize(captured))
    const results = await c.compressPending('workspace-a', NOW)

    // 链式：轮1 压 day（episodic → 日概要并归档 a）+ month/year（原料是种子概要，轮1 就绪）；
    // 轮2 才见日概要 → 压 week（周原料依赖日概要产物）。层级集合齐备即链式完整。
    assert.equal(results.length, 4)
    for (const r of results) {
      assert.equal(r.skipped, false)
      assert.equal(r.reason, 'compressed')
    }
    assert.deepEqual(results.map((r) => r.summary.level).sort(), ['day', 'month', 'week', 'year'])

    // 压缩后不再有待压缩单位（幂等闭环）
    const again = await c.compressPending('workspace-a', NOW)
    assert.equal(again.length, 0)

    // 四层概要都在；日概要在周压缩后归档，非归档 = 新生成的周/月/年
    const all = store.list('workspace-a', { includeArchive: true })
    const summaries = all.filter((e) => e.kind === 'summary')
    assert.equal(summaries.length, 6) // 4 新 + 2 种子（w/m 已归档但仍为 summary）
    assert.deepEqual(summaries.filter((e) => e.archived).map((e) => e.level).sort(), ['day', 'month', 'week'])
    assert.deepEqual(summaries.filter((e) => !e.archived).map((e) => e.level).sort(), ['month', 'week', 'year'])
    const archivedIds = all.filter((e) => e.archived).map((e) => e.id)
    assert.equal(archivedIds.length, 4) // a + 日概要 + w + m
    for (const id of ['a', 'w', 'm']) assert.ok(archivedIds.includes(id))
  })
})

describe('并发幂等（2026-09-13 修复：重复概要桶）', () => {
  /**
   * 生产事故形状：懒压缩钩子（访问记忆时）与周期补压（定时轮询）**各建一个 TimelineCompressor**，
   * 二者并发跑同一桶时，「查已有概要 → await LLM 总结 → 写入」的中间等待让第二个调用者穿过检查
   * → 同一桶两份概要（生产库实测 4 对重复日桶，2026-08-24 / 08-26 / 08-30 / 09-10）。
   */
  test('两实例并发压同一桶 → LLM 只调一次、只写一份概要、原料只归档一次', async () => {
    const kv = new MemoryKv()
    const store = new MemoryStore(kv)
    for (const id of ['a', 'b']) {
      kv.map.set(memoryKey('workspace-a', 'episodic', id), entry({ id, bucket: '2026-08-05' }))
    }

    let calls = 0
    const summarize = async () => {
      calls++
      await new Promise((resolve) => setImmediate(resolve)) // 模拟 LLM 往返（竞态窗口就在这里）
      return '概要正文'
    }
    // 两个实例 = 生产形状（不是同一个实例自己串行，否则测不出锁的作用）
    const c1 = new TimelineCompressor(store, DEFAULT_CONFIG, summarize)
    const c2 = new TimelineCompressor(store, DEFAULT_CONFIG, summarize)

    const [r1, r2] = await Promise.all([
      c1.compressUnit('workspace-a', 'day', '2026-08-05'),
      c2.compressUnit('workspace-a', 'day', '2026-08-05'),
    ])

    assert.deepEqual([r1.reason, r2.reason].sort(), ['already-summarized', 'compressed'])
    assert.equal(calls, 1, 'LLM 只应被调用一次——重复桶的代价首先是一次重复的总结调用')

    const all = store.list('workspace-a', { includeArchive: true })
    const summaries = all.filter((e) => e.kind === 'summary' && e.level === 'day' && e.bucket === '2026-08-05')
    assert.equal(summaries.length, 1, '同一 (scope, level, bucket) 只能存在一份概要')
    assert.deepEqual(all.filter((e) => e.archived).map((e) => e.id).sort(), ['a', 'b'], '原料只归档一次')
    assert.deepEqual(summaries[0].archiveRef.sort(), ['a', 'b'])
  })

  test('写前复核：总结期间他方已写入同桶概要 → 让位不重复写（跨进程形状）', async () => {
    const kv = new MemoryKv()
    const store = new MemoryStore(kv)
    kv.map.set(memoryKey('workspace-a', 'episodic', 'a'), entry({ id: 'a', bucket: '2026-08-05' }))

    // 模拟「另一个进程在本次 LLM 往返期间已完成压缩」（进程内锁覆盖不到的场景）
    const external = entry({
      id: 'ext',
      kind: 'summary',
      level: 'day',
      bucket: '2026-08-05',
      title: '日概要 2026-08-05',
    })
    const summarize = async () => {
      kv.map.set(memoryKey('workspace-a', 'summary', external.id), { ...external })
      return '我这份总结'
    }

    const c = new TimelineCompressor(store, DEFAULT_CONFIG, summarize)
    const result = await c.compressUnit('workspace-a', 'day', '2026-08-05')

    assert.equal(result.skipped, true)
    assert.equal(result.reason, 'already-summarized')
    assert.equal(result.summary.id, 'ext', '让位给已存在的那份（幂等优先于「我这份更好」）')
    assert.deepEqual(result.archivedIds, [], '不得重复归档原料')
    assert.equal(store.get('workspace-a', 'a').archived, false, '原料保持未归档，交给他方流程收尾')
    assert.equal(
      store.list('workspace-a', { includeArchive: true }).filter((e) => e.kind === 'summary').length,
      1,
      '全库仍只有一份同桶概要',
    )
  })
})
