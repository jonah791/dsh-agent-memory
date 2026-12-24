/**
 * 时间压缩线（IMPLEMENTATION.md §3 / DESIGN.md §五）
 *
 * 职责三件套：
 * 1. 时间桶算法：day（YYYY-MM-DD）/ week（ISO 8601 周，周一起，YYYY-Www）/
 *    month（YYYY-MM）/ year（YYYY），全部基于本地时区。
 * 2. 懒压缩触发：访问记忆时发现「上一自然单位已结束且有未压缩条目」→ 生成待压缩单位；
 *    压缩输入 = 该单位全部非归档原料条目，输出 = summary 条目（level/bucket/archiveRef），
 *    原条目冷归档（archived=true，保留不删，可 includeArchive 深挖）。
 * 3. 层级链：日概要（episodic 日条目总结）→ 周概要（7 个日概要再总结）→ 月概要（周概要再总结）→ 年概要（月概要再总结）；只作用于 L3 情景记忆，
 *    L1 事实 / L2 知识永不参与压缩（DESIGN.md §五）。
 *
 * 本模块不触碰 LLM：总结通过 SummarizeFn 注入（summarizer.ts 提供真实实现，
 * 离线测试注入 fake），保持纯逻辑可测。
 */

import type { MemoryConfig } from './types.ts'
import type { Entry, TimelineLevel } from './types.ts'
import type { MemoryStore } from './store.ts'
import { isReadSideSkipTag } from './store.ts'
import { withKeyLock } from './lock.ts'
import type { CompressTraceEvent, CompressTraceSink } from './compress-trace.ts'
import { pushRevision } from './revision.ts'

/** 压缩目标层级（金字塔：日概要 → 周概要 ← 日概要再总结 → 月概要 ← 周概要再总结 → 年概要 ← 月概要再总结） */
export type CompressionLevel = 'day' | 'week' | 'month' | 'year'

/**
 * 压缩单元互斥键（**唯一真源**）：任何需要串行化的调用点都从这里取，
 * 禁止各自拼字符串——键漂移 = 锁静默失效（两把不同的锁保护同一份资源）。
 * 粒度 = scope + 层级 + 桶：不同桶可并行压缩，同桶必须串行。
 */
export function compressUnitKey(scope: string, level: CompressionLevel, bucket: string): string {
  return `agent-memory:compress-unit:${scope}:${level}:${bucket}`
}

/** 待压缩单位：目标层级 + 目标时间桶（上一自然单位） */
export interface PendingCompression {
  level: CompressionLevel
  bucket: string
}

/** 时间桶范围：本地时区 [start, end) 开区间 + 人类可读标签 */
export interface BucketRange {
  start: Date
  end: Date
  label: string
}

/** 压缩调用入参（summarizer.ts / 测试 fake 共用契约） */
export interface SummarizeInput {
  /** 该单位全部非归档原料条目（快照） */
  entries: readonly Entry[]
  /** 目标概要层级 */
  level: CompressionLevel
  /** 目标时间桶（上一自然单位） */
  bucket: string
  /** 桶的时间范围（标题与提示词用） */
  range: BucketRange
  /** 周记模板（建议结构，来自 memory.yml weekly_template，可为空） */
  weeklyTemplate?: string
  /**
   * 正文长度上限（字符）**逐次覆盖**（v0.11.3）；缺省走配置里的 `summaryMaxChars`。
   * 用途：**重压**要用比首次生成更严的尺子（把已超预算的概要压回预算内）。
   */
  maxChars?: number
  /**
   * 调用模式（v0.11.3，缺省 `'compress'`）：
   * - `'compress'`：把**原料条目**压成一份概要（首次生成）
   * - `'recompress'`：把**一份已超预算的概要**再压一次 —— 此时 `entries` 是 `[现有概要]`，
   *   提示词必须换文案：沿用「N 条**原始记忆条目**」的说法会让模型把它当原料、
   *   继续铺陈细节，于是压完还是超预算。
   */
  mode?: 'compress' | 'recompress'
  /**
   * 重压阶段（仅 mode='recompress' 时使用）：
   * - `'segment'`：输入是原概要的一个有界片段，独立压成短摘要，等待合并；
   * - `'merge'`：entries 是同一概要的各段摘要，合并去重为最终正文。
   * 缺省 = 单次整篇重压的快路（保持旧调用形状不变）。
   */
  recompressPhase?: 'segment' | 'merge'
}

/** 总结函数：条目列表 → 概要正文（LLM 直调或测试 fake） */
export type SummarizeFn = (input: SummarizeInput) => Promise<string>

/** 单单位压缩结果 */
export interface CompressUnitResult {
  /** 生成的概要条目；跳过时为 null */
  summary: Entry | null
  /** 已归档的原料条目 id 列表 */
  archivedIds: string[]
  /** true = 本次未执行压缩 */
  skipped: boolean
  /** 结果原因：compressed | no-sources | already-summarized */
  reason: 'compressed' | 'no-sources' | 'already-summarized'
}

/** 重压结果（v0.11.3） */
export interface RecompressResult {
  /** 重压后的概要条目；跳过时为现有条目或 null */
  summary: Entry | null
  /** true = 本次未执行 */
  skipped: boolean
  /**
   * 结果原因：recompressed | recompressed-excerpt | no-summary | within-budget |
   * raced（他方已改动，让位不覆盖）| over-budget（产出仍超预算且无法诚实节选，fail-closed 不落盘）|
   * not-compressible（预算连包装头都容不下、切片超界或预算不足以分给各段，fail-closed）
   *
   * `recompressed-excerpt` 也是落库成功，但正文**不是模型重写**：模型合并稿仍超预算后，
   * 确定性保留其开头与结尾、省略中间并显式标注；完整旧概要照常进入 revisions。
   */
  reason: 'recompressed' | 'recompressed-excerpt' | 'no-summary' | 'within-budget' | 'raced' | 'over-budget' | 'not-compressible'
  /** 重压前正文长度（字符） */
  beforeChars: number
  /** 重压后正文长度（字符） */
  afterChars: number
}

/**
 * 重压的缺省预算（字符，v0.11.3）——**比首压预算更严**。
 *
 * 首压预算 6000 的取值依据是「既有日概要正文中位 6,003 字符」（实测 31 条）；
 * 而重压的触发条件恰恰是「它超了」，若仍用 6000，模型容易贴着上限交卷
 * （实测那批超预算概要正是这样累积出来的：15,507 / 14,134 / 9,866 / 9,101 / 8,726 / 8,449）。
 * 取 4000 ≈ 首压的 2/3 —— 这个「2/3」是**判断**（给模型留出「明显要压」的心理余量），
 * 不是实测最优值；真值待重压上线后用「压完是否回到预算内」的读数校准。
 */
export const DEFAULT_RECOMPRESS_MAX_CHARS = 4000

/**
 * 自动分段重压的固定上界（v0.32.3 · lh-877178a4）。
 *
 * 背景：默认预算 4000 时，17,336 字日概要两次单次重压产出 8,868 / 17,242 字，
 * 只能 fail-closed。这里给「单次快路失败」一条有界退路，不改变快路参数，也不把成本变成无限重试：
 * - 每段原文 ≤ 6000 字（按 Markdown 标题/段落/行/硬字符逐级切）；
 * - 最多 24 段；连快路在内总结调用上界 = 1 + 24 + 1 = 26 次，合并超界时只加一次收紧重试（27 次）；
 *   每次总结内部若遇到 MAX_TOKENS，另由 summarizer 至多恢复一次（传输尝试最多加倍，仍失败即抛）；
 * - 各段合起来只请求内容预算的 75%，合并首次请求 95%、仍超界时收紧到 70% 再试一次——留出模型超写的余量；
 * - 中间产物总长硬闸 = 内容预算的 2 倍；单段已超过完整内容预算、或累计越界即 fail-closed。
 *
 * 字符口径：**maxChars 约束落库后的整条 body**（含更新时间范围/原长的包装头），不是只约束 LLM 原文。
 * 任一环节失败都不写库，原正文/编号/元数据保持不动；只有最终正文通过校验才 update 一次。
 */
export const RECOMPRESS_SEGMENT_INPUT_CHARS = 6000
export const MAX_RECOMPRESS_SEGMENTS = 24
export const RECOMPRESS_SEGMENT_BUDGET_SHARE = 0.75
export const RECOMPRESS_MERGE_BUDGET_SHARE = 0.95
/** 合并仍超界时的唯一一次收紧重试所请求的正文比例（timeline 层总结调用上界因此为 1 + 24 + 2 = 27）。 */
export const RECOMPRESS_MERGE_RECOVERY_BUDGET_SHARE = 0.7
export const RECOMPRESS_INTERMEDIATE_BUDGET_FACTOR = 2
/**
 * 确定性保底节选保留的正文比例：开头 65% / 结尾 35%（**判断，不是拟合值**）。
 * 开头容纳背景与主要结论，结尾容纳最新进展/下一步；不是语义排序，所以节选必须显式标注。
 */
export const RECOMPRESS_EXCERPT_HEAD_SHARE = 0.65
/** 节选正文开头两段之间保留的可见缺口（省略内容不伪造、不粘接成原句）。 */
const RECOMPRESS_EXCERPT_GAP = '\n\n……\n\n'

/** 确定性节选回执：完整输入未落库，只在本次落库正文中保留其首尾声明的字符。 */
export interface RecompressExcerpt {
  text: string
  keptChars: number
  omittedChars: number
}

function recompressExcerptNotice(omittedChars: number): string {
  return `> 长度保底节选（非模型重写）：合并稿仍超预算，确定性保留其部分原文，省略其余 ${omittedChars} 字；完整旧概要见本条修订。\n\n`
}

/** 前缀截断：优先停在段落/换行/句末，须保留目标长度的至少六成，否则安全硬切。 */
function excerptHead(text: string, limit: number): string {
  if (limit <= 0) return ''
  if (text.length <= limit) return text
  const floor = Math.max(1, Math.floor(limit * 0.6))
  const paragraph = text.lastIndexOf('\n\n', limit - 1)
  if (paragraph >= floor) return text.slice(0, paragraph)
  const line = text.lastIndexOf('\n', limit - 1)
  if (line >= floor) return text.slice(0, line)
  let cut = limit
  for (let at = limit - 1; at >= floor; at -= 1) {
    if ('。！？；'.includes(text[at]!)) {
      cut = at + 1
      break
    }
  }
  // 不把 UTF-16 代理对拆成两半（孤立代理项写回 Markdown 没有意义）。
  const high = text.charCodeAt(cut - 1)
  const low = text.charCodeAt(cut)
  if (high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) cut -= 1
  return cut > 0 ? text.slice(0, cut) : ''
}

/** 后缀截断：从头找到首个自然边界（不晚于允许起点的一半），否则安全硬切。 */
function excerptTail(text: string, limit: number): string {
  if (limit <= 0) return ''
  if (text.length <= limit) return text
  const targetStart = text.length - limit
  const maxScan = Math.min(text.length - 1, targetStart + Math.floor(limit * 0.5))
  let start = targetStart
  for (let at = targetStart; at <= maxScan; at += 1) {
    if ('。！？；\n'.includes(text[at]!)) {
      start = at + 1
      // 跳过换行/回车衔接的空白行，但保留缩进与 Markdown 标记。
      while (start < text.length && (text[start] === '\n' || text[start] === '\r')) start += 1
      break
    }
  }
  const low = text.charCodeAt(start)
  if (low >= 0xdc00 && low <= 0xdfff) start += 1
  return start < text.length ? text.slice(start) : ''
}

/**
 * 模型合并稿仍超预算时的**最后一道确定性保底**（纯函数）。
 *
 * 契约：
 * - 不调用模型、不编造内容：保留 `draft` 原样的开头片段 + 可见缺口 + 原样的结尾片段；
 * - 返回值整段 ≤ `contentBudget`，首行显式写明「非模型重写」与省略字数；不足以同时容纳
 *   声明、缺口与至少一字符首尾内容时返回 null（调用方照旧 fail-closed，绝不落半段无声截断）；
 * - 它不承诺语义选择质量（不做重要性排序）；价值是在有界失败后仍给出诚实、可核的短稿，
 *   完整旧概要由 revisions 保留。普通成功路径（模型产出已合格）根本不进入此函数。
 */
export function deterministicRecompressionExcerpt(draft: string, contentBudget: number): RecompressExcerpt | null {
  if (!Number.isFinite(contentBudget) || contentBudget < 1) {
    throw new Error(`重压节选预算非法：${String(contentBudget)}`)
  }
  const budget = Math.floor(contentBudget)
  if (draft.length === 0) return null
  if (draft.length <= budget) return { text: draft, keptChars: draft.length, omittedChars: 0 }
  // 用 draft.length 的数字位数估上界：实际省略数只会更短，通知绝不会因位数变化撑破预算。
  const noticeReserve = recompressExcerptNotice(draft.length).length
  const usable = budget - noticeReserve - RECOMPRESS_EXCERPT_GAP.length
  if (usable < 2) return null
  const headTarget = Math.max(1, Math.floor(usable * RECOMPRESS_EXCERPT_HEAD_SHARE))
  const tailTarget = usable - headTarget
  if (tailTarget < 1) return null
  const head = excerptHead(draft, headTarget)
  const tail = excerptTail(draft, tailTarget)
  if (head.length === 0 || tail.length === 0) return null
  const keptChars = head.length + tail.length
  const omittedChars = draft.length - keptChars
  if (omittedChars <= 0) throw new Error('重压节选内部错误：超预算稿被完整保留')
  const text = `${recompressExcerptNotice(omittedChars)}${head}${RECOMPRESS_EXCERPT_GAP}${tail}`
  if (text.length > budget) throw new Error(`重压节选内部错误：${text.length} > ${budget}`)
  return { text, keptChars, omittedChars }
}

/**
 * 为重压切分原文（纯函数）：优先停在 Markdown 标题，其次空行/段落、换行，最后按字符硬切。
 * 不丢字符、不重复字符（chunks.join('') === text）；每段长度 ≤ limit。
 * 无任何自然边界的超长连续文本（「不可分块」）由最后的硬切兜底，不因找不到章节而放弃。
 */
export function splitSummaryForRecompression(text: string, limit: number): string[] {
  if (!Number.isFinite(limit) || limit < 1) throw new Error(`重压分段上限非法：${String(limit)}`)
  const maxChars = Math.floor(limit)
  if (text.length === 0) return []
  if (text.length <= maxChars) return [text]
  const separators: RegExp[] = [
    /(?=\n#{1,6}[ \t])/,       // 标题起新行：保留前导换行在下一段
    /(?=\n[ \t]*\n)/,          // 空行分段：保留空行在下一段
    /(?=\n)/,                  // 普通换行：保留在下一段
  ]
  const splitAt = (source: string, depth: number): string[] => {
    if (source.length <= maxChars) return [source]
    if (depth >= separators.length) {
      const hard: string[] = []
      let at = 0
      while (at < source.length) {
        let end = Math.min(at + maxChars, source.length)
        // 容量允许时不要切在 UTF-16 代理对中间：孤立代理项送进 LLM 可能在编码侧损坏。
        const high = end > at && end < source.length ? source.charCodeAt(end - 1) : 0
        const low = end < source.length ? source.charCodeAt(end) : 0
        if (end - at >= 2 && high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) end -= 1
        hard.push(source.slice(at, end))
        at = end
      }
      return hard
    }
    const parts = source.split(separators[depth]!)
    if (parts.length <= 1) return splitAt(source, depth + 1)
    const chunks: string[] = []
    let current = ''
    for (const part of parts) {
      if (part.length === 0) continue
      if (part.length > maxChars) {
        if (current.length > 0) {
          chunks.push(current)
          current = ''
        }
        chunks.push(...splitAt(part, depth + 1))
        continue
      }
      if (current.length > 0 && current.length + part.length > maxChars) {
        chunks.push(current)
        current = ''
      }
      current += part
    }
    if (current.length > 0) chunks.push(current)
    return chunks
  }
  return splitAt(text, 0)
}

/** 层级显示名（概要标题用） */
const LEVEL_LABEL: Record<CompressionLevel, string> = {
  day: '日概要',
  week: '周概要',
  month: '月概要',
  year: '年概要',
}

/** 一昼夜毫秒数（bucket 计算用） */
const DAY_MS = 86_400_000

// ---------- 时间桶纯函数（本地时区） ----------

/** 本地时区日期 → 日桶键 YYYY-MM-DD */
export function dayBucket(date: Date): string {
  return fmtDate(date)
}

/**
 * 本地时区日期 → ISO 8601 周桶键 YYYY-Www（周一起算）。
 * 算法：取该日所在周的周四（ISO 周归属周）→ 该周四所在年即周属年 →
 * 周数 = ceil(周四年内天数 / 7)。边界正确：12 月末可能归次年 W01，
 * 1 月初可能归上年 W53。
 */
export function weekBucket(date: Date): string {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate())
  const weekdayOffset = (d.getDay() + 6) % 7 // 周一=0 … 周日=6
  const thursday = new Date(d)
  thursday.setDate(d.getDate() - weekdayOffset + 3)
  const weekYear = thursday.getFullYear()
  const jan1 = new Date(weekYear, 0, 1)
  const dayOfYear = Math.floor((thursday.getTime() - jan1.getTime()) / DAY_MS) + 1
  const week = Math.ceil(dayOfYear / 7)
  return `${weekYear}-W${String(week).padStart(2, '0')}`
}

/** 本地时区日期 → 月桶键 YYYY-MM */
export function monthBucket(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
}

/** 本地时区日期 → 年桶键 YYYY */
export function yearBucket(date: Date): string {
  return String(date.getFullYear())
}

/** 按层级取桶键（day/week/month/year 统一入口） */
export function bucketKey(level: TimelineLevel, date: Date): string {
  switch (level) {
    case 'day': return dayBucket(date)
    case 'week': return weekBucket(date)
    case 'month': return monthBucket(date)
    case 'year': return yearBucket(date)
  }
}

/**
 * 上一自然单位桶键（本地时区）：
 * - day：前一天；week：前 7 天（同星期几，保证跨年正确）；month：上一月；year：上一年
 */
export function previousBucketKey(level: TimelineLevel, date: Date): string {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate())
  switch (level) {
    case 'day': {
      d.setDate(d.getDate() - 1)
      return dayBucket(d)
    }
    case 'week': {
      d.setDate(d.getDate() - 7)
      return weekBucket(d)
    }
    case 'month': {
      return monthBucket(new Date(d.getFullYear(), d.getMonth() - 1, 1))
    }
    case 'year': {
      return yearBucket(new Date(d.getFullYear() - 1, 0, 1))
    }
  }
}

/**
 * 桶键 → 本地时区时间范围 [start, end) + 人类可读标签。
 * week 桶解析用 ISO 周起算（第 1 周 = 含 1 月 4 日的周，周一起）。
 */
export function bucketRange(level: TimelineLevel, bucket: string): BucketRange {
  switch (level) {
    case 'day': {
      const [y, m, d] = parseDayBucket(bucket)
      const start = new Date(y, m - 1, d)
      return { start, end: addDays(start, 1), label: bucket }
    }
    case 'week': {
      const { year, week } = parseWeekBucket(bucket)
      const start = weekStart(year, week)
      const end = addDays(start, 7)
      return { start, end, label: `${bucket}（${fmtDate(start)} ~ ${fmtDate(addDays(end, -1))}）` }
    }
    case 'month': {
      const [y, m] = parseMonthBucket(bucket)
      const start = new Date(y, m - 1, 1)
      const end = new Date(y, m, 1)
      return { start, end, label: `${bucket}（${fmtDate(start)} ~ ${fmtDate(addDays(end, -1))}）` }
    }
    case 'year': {
      const y = parseYearBucket(bucket)
      const start = new Date(y, 0, 1)
      const end = new Date(y + 1, 0, 1)
      return { start, end, label: `${bucket}（${fmtDate(start)} ~ ${fmtDate(addDays(end, -1))}）` }
    }
  }
}

/**
 * 下级桶是否属于上级单位（压缩链归属判断）。
 * 以桶范围起点落入上级单位范围为准：周的归属取周一起点所在月（跨月周归入其开始的月）。
 */
export function bucketBelongsTo(
  level: TimelineLevel,
  bucket: string,
  upperLevel: TimelineLevel,
  upperBucket: string,
): boolean {
  const lower = bucketRange(level, bucket)
  const upper = bucketRange(upperLevel, upperBucket)
  return lower.start.getTime() >= upper.start.getTime() && lower.start.getTime() < upper.end.getTime()
}

// ---------- 原料匹配与懒压缩触发 ----------

/**
 * 该条目是否是指定目标层级的压缩原料（非归档）。
 * 金字塔链：day ← episodic 日条目；week ← day 概要（7 个日概要再总结）；
 * month ← week 概要；year ← month 概要。
 * fact / knowledge 永不参与（DESIGN.md §五：只作用于 L3 情景记忆）。
 */
function isSourceFor(entry: Entry, level: CompressionLevel, upperBucket: string): boolean {
  if (entry.archived) return false
  switch (level) {
    case 'day': {
      if (entry.kind !== 'episodic') return false
      const day = entry.bucket ?? dayBucket(new Date(entry.createdAt))
      return bucketBelongsTo('day', day, 'day', upperBucket)
    }
    case 'week': {
      if (entry.kind !== 'summary' || entry.level !== 'day') return false
      if (entry.bucket === null) return false
      return bucketBelongsTo('day', entry.bucket, 'week', upperBucket)
    }
    case 'month': {
      if (entry.kind !== 'summary' || entry.level !== 'week') return false
      if (entry.bucket === null) return false
      return bucketBelongsTo('week', entry.bucket, 'month', upperBucket)
    }
    case 'year': {
      if (entry.kind !== 'summary' || entry.level !== 'month') return false
      if (entry.bucket === null) return false
      return bucketBelongsTo('month', entry.bucket, 'year', upperBucket)
    }
  }
}

/**
 * 单个候选桶的判定（v0.8：把「为什么没压」变成一等结果）。
 * 语义 = 原 `findPendingCompressions` 里那串 `continue` 的**命名化**，判定优先级即短路顺序：
 * `not-ended`（单位未结束）→ `no-sources`（无未归档原料）→ `already-summarized`（已有同层概要）→ `pending`。
 */
export type CompressDecision = 'pending' | 'not-ended' | 'no-sources' | 'already-summarized'

/** 一个候选桶的判定行 */
export interface CompressVerdict {
  level: CompressionLevel
  bucket: string
  decision: CompressDecision
}

/**
 * 逐桶判定（**判据单一真源**）：扫描当前 scope 条目，对**每个候选桶**给出它在金字塔上的处境。
 *
 * 候选桶 = 所有条目的该层级桶 + 上一自然单位。
 * - day 层优先用条目自身 `bucket`（episodic/日概要落库时即日桶，可能与 createdAt 推算不一致）；
 *   上层（week/month/year）按 `createdAt` 推算归属桶（低层 summary 的 bucket 不是本层桶）。
 * - 不只上一单位：凡已结束（`range.end <= now`）且有原料、无同层概要的桶全部补压——
 *   历史缺口（如插件上线前的天）也能补齐，保证金字塔完整。
 * - 幂等：目标桶已存在同层级概要 → 不算待压缩（不重复压缩）。
 *
 * ⚠ 本函数是 `findPendingCompressions` 的**唯一实现来源**——后者只做过滤，
 * 禁止两处各自维护一套判定（§5.22 判据单一真源）。
 * @param entries - scope 全量条目（含归档，供幂等检查；通常为 `store.list(scope, {includeArchive:true})`）
 * @param config - 项目记忆配置（`timeline.*` 开关决定哪些层级启用）
 * @param now - 当前时刻（测试注入固定时刻）
 * @returns 判定行列表（按 日→周→月→年 顺序，层级内按候选桶发现顺序）
 */
export function explainCompressions(
  entries: readonly Entry[],
  config: MemoryConfig,
  now: Date = new Date(),
): CompressVerdict[] {
  const verdicts: CompressVerdict[] = []
  const levels: CompressionLevel[] = ['day', 'week', 'month', 'year']
  for (const level of levels) {
    if (!config.timeline[level]) continue
    const candidates = new Set<string>()
    for (const entry of entries) {
      if (level === 'day' && typeof entry.bucket === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(entry.bucket)) {
        candidates.add(entry.bucket) // 仅日桶格式（episodic/日概要）；周/月/年概要的 bucket 不是日桶
        continue
      }
      const d = new Date(entry.createdAt)
      if (isFinite(d.getTime())) candidates.add(bucketKey(level, d))
    }
    candidates.add(previousBucketKey(level, now))
    for (const bucket of candidates) {
      verdicts.push({ level, bucket, decision: judgeBucket(entries, level, bucket, now) })
    }
  }
  return verdicts
}

/** 单桶判定（短路顺序 = 判定优先级，见 `CompressDecision`） */
function judgeBucket(
  entries: readonly Entry[],
  level: CompressionLevel,
  bucket: string,
  now: Date,
): CompressDecision {
  // 只压「已结束」单位：桶范围终点 <= now；当前单位未结束不动（条目仍可能追加）
  const range = bucketRange(level, bucket)
  if (range.end.getTime() > now.getTime()) return 'not-ended'
  const hasSources = entries.some((entry) => isSourceFor(entry, level, bucket))
  if (!hasSources) return 'no-sources'
  const already = entries.some(
    (entry) => entry.kind === 'summary' && entry.level === level && entry.bucket === bucket,
  )
  if (already) return 'already-summarized'
  return 'pending'
}

/**
 * 懒压缩触发：从逐桶判定里取出待压缩单位（**只做过滤，不重写判据**）。
 * - 层级顺序 day→week→month→year：compressPending 循环调用，链式原料就绪。
 * @param entries - scope 全量条目（含归档）
 * @param config - 项目记忆配置
 * @param now - 当前时刻（测试注入固定时刻）
 * @returns 待压缩单位列表（按 日→周→月→年 顺序）
 */
export function findPendingCompressions(
  entries: readonly Entry[],
  config: MemoryConfig,
  now: Date = new Date(),
): PendingCompression[] {
  return explainCompressions(entries, config, now)
    .filter((v) => v.decision === 'pending')
    .map((v) => ({ level: v.level, bucket: v.bucket }))
}

// ---------- 压缩执行（TimelineCompressor） ----------

/**
 * 时间压缩器：把「上一自然单位的原料条目」压缩为概要条目并冷归档原料。
 * 依赖注入：store（T1 存储层）+ config（T2 配置）+ summarize（summarizer.ts 或测试 fake）
 * + `trace`（v0.8 证据层，**可选**：不给即完全不落轨迹，行为零差异——零回归硬约束）。
 */
export class TimelineCompressor {
  constructor(
    private readonly store: MemoryStore,
    private readonly config: MemoryConfig,
    private readonly summarize: SummarizeFn,
    private readonly trace?: CompressTraceSink,
  ) {}

  /** 交出一条轨迹事件（接收器自身吞错；本方法不做任何判定、不改任何状态） */
  private emit(event: CompressTraceEvent): void {
    this.trace?.(event)
  }

  /**
   * 压缩指定单位（**并发安全入口**）：按 (scope, level, bucket) 串行执行。
   *
   * 为什么必须加锁（2026-09-13 生产事故）：两个入口各建一个本类实例——懒压缩钩子（访问记忆时）
   * 与周期补压（定时轮询）。下面的临界区「查已有概要 → await LLM 总结 → 写入」中间横着一次
   * LLM 往返，第二个调用者能穿过同一道检查 → 同一桶写出两份概要（生产库实测 4 对重复日桶，
   * 每对代价 = 一次重复的 LLM 调用 + 一份重复归档）。锁语义与边界见 lock.ts。
   */
  async compressUnit(scope: string, level: CompressionLevel, bucket: string): Promise<CompressUnitResult> {
    return withKeyLock(compressUnitKey(scope, level, bucket), () =>
      this.compressUnitLocked(scope, level, bucket),
    )
  }

  /**
   * 压缩指定单位的临界区实现（调用者已持锁）：收集原料 → LLM 总结 → 写 summary 条目（含 archiveRef）→ 原料冷归档。
   * 幂等：目标桶已有同层级概要 → 跳过；无原料 → 跳过。
   */
  private async compressUnitLocked(scope: string, level: CompressionLevel, bucket: string): Promise<CompressUnitResult> {
    const all = this.store.list(scope, { includeArchive: true })

    // 幂等：该桶已有同层级概要
    const existing = all.find((e) => e.kind === 'summary' && e.level === level && e.bucket === bucket)
    if (existing !== undefined) {
      return { summary: null, archivedIds: [], skipped: true, reason: 'already-summarized' }
    }

    // 原料：该单位全部非归档条目
    const sources = all.filter((e) => isSourceFor(e, level, bucket))
    if (sources.length === 0) {
      return { summary: null, archivedIds: [], skipped: true, reason: 'no-sources' }
    }

    // LLM 直调总结（summarizer.ts 实现 / 测试 fake）
    const range = bucketRange(level, bucket)
    const text = await this.summarize({
      entries: sources,
      level,
      bucket,
      range,
      weeklyTemplate: this.config.weeklyTemplate,
    })
    if (text.trim().length === 0) {
      throw new Error(`时间压缩失败：${level} ${bucket} 总结产出为空`)
    }

    // 写前复核（2026-09-13）：进程内锁已经串行化，但多实例共享同一 DSH_HOME 时（并行会话是常态工况），
    // 另一进程可能在这段 LLM 往返期间已写入本桶概要——重复概要一旦落库只能人工去重，
    // 故**写入之前**再读一次（必须早于下面的 remember，写在之后就会命中自己刚写的那份、
    // 导致原料永不归档）；已存在即让位，不写不归档（幂等优先于「我这份更好」）。
    const fresh = this.store.list(scope, { includeArchive: true })
    const raced = fresh.find((e) => e.kind === 'summary' && e.level === level && e.bucket === bucket)
    if (raced !== undefined) {
      return { summary: raced, archivedIds: [], skipped: true, reason: 'already-summarized' }
    }

    // 概要条目：标题 = 层级 + 时间范围；正文 = 自动元数据头 + LLM 正文；archiveRef = 原料 id
    //
    // ⚠ 标签并集**必须排除读取侧跳过判据**（2026-12-08 · v0.67 实测事故）：
    // `COLD_CHECKPOINT_TAG` 这类标签答的是「这条要不要被检索面跳过」，属于**逐条身份**，
    // 不是「这条涉及什么」的分类。原料里含压缩检查点很常见（每个有压缩的日子都有），
    // 一并集就等于给概要盖了「跳过我」的标记 ⇒ **概要自己从检索面消失**。
    // 实测中招 33 条 summary（含月概要 2026-11 / 周概要 W49），后果是最近一个月的历史整段失明。
    // 判据真源在 store.ts::isReadSideSkipTag（`list` 的跳过判据与这里同源，杜绝两处漂移）。
    const tags = [...new Set(sources.flatMap((e) => e.tags).filter((tag) => !isReadSideSkipTag(tag)))].slice(0, 32)
    const created = await this.store.remember({
      kind: 'summary',
      title: `${LEVEL_LABEL[level]} ${range.label}`,
      body: `> 时间范围：${range.label} · 来源 ${sources.length} 条

${text}`,
      tags,
      scope,
      level,
      bucket,
      source: { reason: `时间压缩：${level} ${bucket}，覆盖 ${sources.length} 条原料` },
      archiveRef: sources.map((e) => e.id),
    })

    // 原料冷归档（保留不删，可 includeArchive 深挖）；因果记入 archival（v0.21.0）。
    // `merged` 而非 `refuted`：内容并进了概要、换了位置，**不是被否定**——引用方不必撤，
    // 只需知道「原文在概要的 archiveRef 里」。
    const archivedIds: string[] = []
    for (const source of sources) {
      await this.store.forget(scope, source.id, {
        reasonType: 'merged',
        reason: `已压缩入概要 ${created.id}（${level} ${bucket}）`,
      })
      archivedIds.push(source.id)
    }

    const summary = this.store.get(scope, created.id)
    return { summary: summary ?? null, archivedIds, skipped: false, reason: 'compressed' }
  }

  /**
   * 重压指定桶的概要（v0.11.3）：用**现有概要正文**作为输入，按更严的预算重新总结，
   * **整体替换**正文。
   *
   * 为什么用现有概要而不是重跑原料：概要是**导航层**（职责是指路、不是存档），
   * 原料的 `archiveRef` 一直可深挖 ⇒ 用概要自重压既够用又便宜得多（原料可能几千条）。
   *
   * ⚠ 为什么必须 `update` 而非 `remember`：同 title 走 `remember` 会命中 L2/L3 指纹合并
   * （`mergeEntry` 把正文**追加**）⇒ 压完反而更大。`update` 是整体替换，
   * 且 `pushRevision` 留下旧正文可回溯。
   *
   * **故意不做幂等**：常规压缩「已存在即跳过」是对的（避免重复 LLM 调用 + 重复归档），
   * 但重压本身就是对那个结果的**显式否定**，由调用者（人）逐条决定压哪条。
   * 唯一的前置检查是「已经不再超预算就别白跑一次 LLM」（`within-budget`）。
   */
  async recompressUnit(
    scope: string,
    level: CompressionLevel,
    bucket: string,
    opts: { maxChars?: number } = {},
  ): Promise<RecompressResult> {
    return withKeyLock(compressUnitKey(scope, level, bucket), () =>
      this.recompressUnitLocked(scope, level, bucket, opts),
    )
  }

  private async recompressUnitLocked(
    scope: string,
    level: CompressionLevel,
    bucket: string,
    opts: { maxChars?: number },
  ): Promise<RecompressResult> {
    const all = this.store.list(scope, { includeArchive: true })
    const existing = all.find((e) => e.kind === 'summary' && e.level === level && e.bucket === bucket)
    if (existing === undefined) {
      return { summary: null, skipped: true, reason: 'no-summary', beforeChars: 0, afterChars: 0 }
    }
    const beforeChars = existing.body.length
    const maxChars = opts.maxChars ?? DEFAULT_RECOMPRESS_MAX_CHARS
    if (beforeChars <= maxChars) {
      return { summary: existing, skipped: true, reason: 'within-budget', beforeChars, afterChars: beforeChars }
    }

    const range = bucketRange(level, bucket)
    const header = `> 时间范围：${range.label} · 重压自 ${beforeChars} 字\n\n`
    // maxChars 量的是**落库后的完整 body**。先扣掉每次都会重写的包装头，LLM 正文只能用它剩下的额度。
    const contentBudget = maxChars - header.length
    if (contentBudget <= 0) {
      return { summary: existing, skipped: true, reason: 'not-compressible', beforeChars, afterChars: beforeChars }
    }

    // ── 快路：整篇一次重压（保留旧调用形状与 maxChars 透传）─────────────────
    const text = await this.summarize({
      entries: [existing],
      level,
      bucket,
      range,
      maxChars,
      mode: 'recompress',
    })
    const racedAfterSingle = this.racedRecompression(scope, existing)
    if (racedAfterSingle !== null) return racedAfterSingle
    const trimmed = text.trim()
    if (trimmed.length === 0) {
      throw new Error(`概要重压失败：${level} ${bucket} 总结产出为空`)
    }

    // 快路成功：LLM 正文 + 包装头都压进 maxChars 才允许落库（旧版只量 LLM 原文，头会把总长顶出预算）。
    if (trimmed.length <= contentBudget) {
      return this.commitRecompression(scope, existing, beforeChars, `${header}${trimmed}`)
    }

    // ── 慢路：单次仍超预算 → 有界分段压缩 → 合并 → 最终长度校验 ─────────────────
    return this.recompressSegmented(scope, level, bucket, existing, range, header, contentBudget)
  }

  /**
   * 分段重压（分段本身不落库；只有合并结果通过校验才调用一次 store.update）。
   *
   * 先对原稿做有界切片，每片独立压成段摘要，再把各段摘要合并成最终正文。
   * 每次 await 后都按「正文 + updatedAt」精确比对原始快照：他方在这段很长的时间里改过就 raced 让位。
   * 任一中间输出超界/为空即停，不写库、不丢原修订；总调用数由切片上限固定（不是递归重试）。
   */
  private async recompressSegmented(
    scope: string,
    level: CompressionLevel,
    bucket: string,
    existing: Entry,
    range: BucketRange,
    header: string,
    contentBudget: number,
  ): Promise<RecompressResult> {
    const beforeChars = existing.body.length
    // 至少切成两片（单次快路已经试过整篇）；自然边界怎么切都不丢字符，无边界时硬切。
    const segmentLimit = Math.min(RECOMPRESS_SEGMENT_INPUT_CHARS, Math.max(1, Math.ceil(existing.body.length / 2)))
    const chunks = splitSummaryForRecompression(existing.body, segmentLimit)
    if (chunks.length <= 1 || chunks.length > MAX_RECOMPRESS_SEGMENTS || contentBudget < chunks.length) {
      return { summary: existing, skipped: true, reason: 'not-compressible', beforeChars, afterChars: beforeChars }
    }

    const segmentRequest = Math.max(1, Math.floor(contentBudget * RECOMPRESS_SEGMENT_BUDGET_SHARE / chunks.length))
    const intermediateLimit = Math.max(1, Math.floor(contentBudget * RECOMPRESS_INTERMEDIATE_BUDGET_FACTOR))
    const segmentEntries: Entry[] = []
    let intermediateChars = 0
    for (const [index, chunk] of chunks.entries()) {
      const raw = await this.summarize({
        entries: [{
          ...existing,
          id: `${existing.id}:recompress-input:${index + 1}`,
          title: `${existing.title} · 分段 ${index + 1}/${chunks.length}`,
          body: chunk,
        }],
        level,
        bucket,
        range,
        maxChars: segmentRequest,
        mode: 'recompress',
        recompressPhase: 'segment',
      })
      const raced = this.racedRecompression(scope, existing)
      if (raced !== null) return raced
      const part = raw.trim()
      if (part.length === 0) {
        throw new Error(`概要重压失败：${level} ${bucket} 第 ${index + 1}/${chunks.length} 段总结产出为空`)
      }
      // 单段已经超过最终全部内容预算，或累计中间产物越过上界 ⇒ fail-closed，不把失控输入送进合并调用。
      if (part.length > contentBudget || intermediateChars + part.length > intermediateLimit) {
        return { summary: existing, skipped: true, reason: 'over-budget', beforeChars, afterChars: part.length }
      }
      intermediateChars += part.length
      segmentEntries.push({
        ...existing,
        id: `${existing.id}:recompress-part:${index + 1}`,
        title: `${existing.title} · 分段摘要 ${index + 1}/${chunks.length}`,
        body: part,
      })
    }

    const mergeRequest = Math.max(1, Math.floor(contentBudget * RECOMPRESS_MERGE_BUDGET_SHARE))
    const mergeOnce = async (maxChars: number): Promise<{ merged: string; raced: RecompressResult | null }> => {
      const raw = await this.summarize({
        entries: segmentEntries,
        level,
        bucket,
        range,
        maxChars,
        mode: 'recompress',
        recompressPhase: 'merge',
      })
      const raced = this.racedRecompression(scope, existing)
      return { merged: raced === null ? raw.trim() : '', raced }
    }
    // 第一次按 95% 请求；模型输出仍超内容预算时，用同一批段摘要把请求收紧到 70%
    // 再试**一次**，给「贴预算交卷」留出余量。首次合格不触发。
    // 两次都超时，不拿更大的输出当结果：选两份里较短的完整合并稿，走确定性节选保底。
    // 保底仍需通过同一个内容预算（通知与首尾实际长度都计入），装不下声明就照旧失败关闭。
    let attempt = await mergeOnce(mergeRequest)
    if (attempt.raced !== null) return attempt.raced
    let merged = attempt.merged
    if (merged.length === 0) {
      throw new Error(`概要重压失败：${level} ${bucket} 合并产出为空`)
    }
    const overlongDrafts: string[] = []
    if (merged.length > contentBudget) {
      overlongDrafts.push(merged)
      const recoveryRequest = Math.max(1, Math.floor(contentBudget * RECOMPRESS_MERGE_RECOVERY_BUDGET_SHARE))
      if (recoveryRequest < mergeRequest) {
        attempt = await mergeOnce(recoveryRequest)
        if (attempt.raced !== null) return attempt.raced
        merged = attempt.merged
        if (merged.length === 0) {
          throw new Error(`概要重压失败：${level} ${bucket} 合并重试产出为空`)
        }
        if (merged.length > contentBudget) overlongDrafts.push(merged)
      }
    }
    if (merged.length > contentBudget) {
      const shortest = overlongDrafts.reduce((a, b) => (a.length <= b.length ? a : b))
      const excerpt = deterministicRecompressionExcerpt(shortest, contentBudget)
      // 最终闸同样适用：正文 + 包装头必须 ≤ maxChars；通知都装不下就不落盘，绝不无声截断。
      if (excerpt === null) {
        return { summary: existing, skipped: true, reason: 'over-budget', beforeChars, afterChars: shortest.length }
      }
      return this.commitRecompression(
        scope,
        existing,
        beforeChars,
        `${header}${excerpt.text}`,
        'recompressed-excerpt',
      )
    }
    // 最终闸：模型合并输出 + 包装头必须 ≤ maxChars（contentBudget 已扣除头长）。
    return this.commitRecompression(scope, existing, beforeChars, `${header}${merged}`)
  }

  /**
   * 跨 await 的快照复核：只比较正文长度不够（同长度改写会漏掉）；同时比较 updatedAt。
   * 缺失、正文变了、或更新时间变了都让位（raced）。调用者拿到非 null 就直接 return。
   */
  private racedRecompression(scope: string, original: Entry): RecompressResult | null {
    const fresh = this.store.get(scope, original.id)
    if (fresh !== undefined && fresh.body === original.body && fresh.updatedAt === original.updatedAt) return null
    return {
      summary: fresh ?? null,
      skipped: true,
      reason: 'raced',
      beforeChars: original.body.length,
      afterChars: fresh?.body.length ?? 0,
    }
  }

  /** 唯一写点：整体替换正文并把旧正文推入 revisions（复用 update 的同一快照实现）。 */
  private async commitRecompression(
    scope: string,
    existing: Entry,
    beforeChars: number,
    body: string,
    reason: 'recompressed' | 'recompressed-excerpt' = 'recompressed',
  ): Promise<RecompressResult> {
    const updated = await this.store.update(scope, existing.id, {
      body,
      revisions: pushRevision(
        existing,
        'replace',
        undefined,
        reason === 'recompressed-excerpt'
          ? 'memory_recompress：自动合并仍超预算，确定性节选保底并整体替换（非模型重写）'
          : 'memory_recompress：自动重压并整体替换',
      ),
    })
    if (updated === undefined) {
      return { summary: null, skipped: true, reason: 'no-summary', beforeChars, afterChars: 0 }
    }
    return { summary: updated, skipped: false, reason, beforeChars, afterChars: updated.body.length }
  }

  /**
   * 懒压缩入口：扫描待压缩单位并逐个压缩（访问记忆时调用一次）。
   * 循环直到无待压缩：day 概要生成 → 归档日条目 → 下一轮 week 才能看到 day 概要原料，
   * 周 → 月 → 年 链式推进；每轮至少压一个单位否则退出（幂等有界）。
   *
   * v0.8 证据层：**首轮**落一条 `scan`（候选桶数 + 待压数 + 非待压判定分布 + 逐桶样本
   * ⇒ 直接回答「为什么偏偏这个桶没压」），每个单元落一条 `unit`，收尾落一条 `end`，
   * 异常落 `error` 后**原样上抛**（只加观测，不改控制流）。
   * 只在首轮记 scan：后续轮是链式推进的中间态，会掩盖「本轮扫描到底看到了什么」的全貌。
   */
  async compressPending(scope: string, now: Date = new Date()): Promise<CompressUnitResult[]> {
    const results: CompressUnitResult[] = []
    const startedAt = Date.now()
    let scanned = false
    for (;;) {
      const all = this.store.list(scope, { includeArchive: true })
      const verdicts = explainCompressions(all, this.config, now)
      const pending = verdicts.filter((v) => v.decision === 'pending')
      if (!scanned) {
        scanned = true
        const skipped: Record<string, number> = {}
        for (const v of verdicts) {
          if (v.decision === 'pending') continue
          skipped[v.decision] = (skipped[v.decision] ?? 0) + 1
        }
        this.emit({
          scope,
          phase: 'scan',
          candidates: verdicts.length,
          pending: pending.length,
          skipped,
          sample: verdicts.map((v) => `${v.level} ${v.bucket} ${v.decision}`),
        })
      }
      if (pending.length === 0) break
      for (const p of pending) {
        const unitStarted = Date.now()
        try {
          const result = await this.compressUnit(scope, p.level, p.bucket)
          results.push(result)
          this.emit({
            scope,
            phase: 'unit',
            level: p.level,
            bucket: p.bucket,
            reason: result.reason,
            archived: result.archivedIds.length,
            chars: result.summary?.body.length ?? 0,
            durMs: Date.now() - unitStarted,
          })
        } catch (error) {
          this.emit({
            scope,
            phase: 'error',
            level: p.level,
            bucket: p.bucket,
            message: (error as Error).message,
            durMs: Date.now() - unitStarted,
          })
          throw error
        }
      }
    }
    this.emit({
      scope,
      phase: 'end',
      units: results.filter((r) => r.reason === 'compressed').length,
      totalMs: Date.now() - startedAt,
    })
    return results
  }
}

// ---------- 解析与格式化辅助 ----------

/** 本地日期 → YYYY-MM-DD */
function fmtDate(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/** 加天数（本地日期运算，跨月/跨年由 Date 自动进位） */
function addDays(d: Date, days: number): Date {
  const out = new Date(d.getFullYear(), d.getMonth(), d.getDate())
  out.setDate(out.getDate() + days)
  return out
}

/** ISO 周 → 该周周一（本地时区）。第 1 周 = 含 1 月 4 日的周 */
function weekStart(year: number, week: number): Date {
  const jan4 = new Date(year, 0, 4)
  const jan4Offset = (jan4.getDay() + 6) % 7
  const start = new Date(year, 0, 4 - jan4Offset)
  start.setDate(start.getDate() + (week - 1) * 7)
  return start
}

/** 'YYYY-MM-DD' → [年, 月, 日]（非法格式 fail loud） */
function parseDayBucket(bucket: string): [number, number, number] {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(bucket)
  if (m === null) throw new Error(`非法日桶键：${bucket}`)
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

/** 'YYYY-Www' → { year, week }（非法格式 fail loud） */
function parseWeekBucket(bucket: string): { year: number; week: number } {
  const m = /^(\d{4})-W(\d{2})$/.exec(bucket)
  if (m === null) throw new Error(`非法周桶键：${bucket}`)
  const week = Number(m[2])
  if (week < 1 || week > 53) throw new Error(`非法周桶键（周数越界）：${bucket}`)
  return { year: Number(m[1]), week }
}

/** 'YYYY-MM' → [年, 月]（非法格式 fail loud） */
function parseMonthBucket(bucket: string): [number, number] {
  const m = /^(\d{4})-(\d{2})$/.exec(bucket)
  if (m === null) throw new Error(`非法月桶键：${bucket}`)
  return [Number(m[1]), Number(m[2])]
}

/** 'YYYY' → 年（非法格式 fail loud） */
function parseYearBucket(bucket: string): number {
  const m = /^(\d{4})$/.exec(bucket)
  if (m === null) throw new Error(`非法年桶键：${bucket}`)
  return Number(m[1])
}
