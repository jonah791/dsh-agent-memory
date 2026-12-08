/**
 * 存储层：条目 CRUD + 去重合并（IMPLEMENTATION.md §2.2）
 *
 * 对接 ctx.storage.domain 的 kv 表（KvTable<string, Entry>）：
 * - key 格式 `<scope>:<kind>:<id>`（domain 即命名空间，规格 §2.2 取证结论）
 * - 读取走内存快照（get/entries 均为同步），写入走 put/delete（持久化后生效）
 * - 去重合并：L1 按 (scope, key) 精确匹配 → updated；L2/L3 按 title 归一化指纹 → merged
 * - 归档条目（archived）不参与查重——冷归档是「保留但不活跃」，新写入应新建
 *
 * 通过最小 KvLike 接口注入 kv 表，离线测试可注入内存 mock（官方
 * storage-domain 测试即此模式：tests/helpers/memory-backend.ts）。
 */

import { randomUUID } from 'node:crypto'
import type { ArchiveReasonType, ArchiveRecord, Entry, EntryKind, EntryStatus, Grounding, MemType, Provenance, RememberResult, Space, Subject, TimelineLevel } from './types.ts'
import { COLD_CHECKPOINT_TAG } from './types.ts'

/** 转出冷存档标签（v0.22.1）：读取侧（list 的跳过判据）与写入侧（compaction-sink 盖章）共用同一真源 */
export { COLD_CHECKPOINT_TAG }

/**
 * **读取侧跳过判据标签**（2026-12-08 · v0.67）——命中任一即「默认检索面看不见这条」。
 *
 * 它与分类标签（`compaction` / `判据` / `技能`）是**两种东西**，区别在于：
 * - 分类标签答「这条涉及什么」⇒ **可以被并集继承**（摘要覆盖了什么主题，就该带什么主题）；
 * - 读取侧判据答「这条要不要被跳过」⇒ **逐条身份，不可继承**。
 *
 * ⚠ 这个区分不是洁癖，是实测事故：`timeline.ts` 的摘要标签是原料并集，
 * 而原料里含压缩检查点（带 `COLD_CHECKPOINT_TAG`）⇒ 概要一落库就自带「跳过我」的标记
 * ⇒ **概要自己从检索面消失**。实测全库 33 条 summary 中招（33/33 的 archiveRef 都含冷存档原料，
 * 反向对照 104 条正常摘要仅 1 条）；后果可复现：`recall('月概要 2026-11')` 返回 08/09/10，
 * 偏偏差了最近那个月。**概要层是长期记忆的骨架，它被隐藏 = 最近的历史整段失明。**
 *
 * 新增读取侧跳过判据时**只改这一处**（list 的判据与 timeline 的过滤都从这里取）。
 */
export const READ_SIDE_SKIP_TAGS: ReadonlySet<string> = new Set<string>([COLD_CHECKPOINT_TAG])

/** 单个标签是否是读取侧跳过判据（timeline 的「不可继承」过滤按标签粒度用这个） */
export function isReadSideSkipTag(tag: string): boolean {
  return READ_SIDE_SKIP_TAGS.has(tag)
}

/** 这条是否命中了读取侧跳过判据（`list` 与「标签不可继承」规则共用同一判据，杜绝两处漂移） */
export function isReadSideSkipTagged(entry: Pick<Entry, 'tags'>): boolean {
  const tags = entry.tags
  if (tags === undefined || tags.length === 0) return false
  for (const tag of tags) {
    if (isReadSideSkipTag(tag)) return true
  }
  return false
}

/**
 * kv 最小接口：KvTable<string, Entry> 的能力子集。
 * 生产由 storage-domain 的 table('entries') 满足；测试注入内存实现。
 */
export interface KvLike {
  /** 同步读单条；不存在返回 undefined */
  get(key: string): Entry | undefined
  /** 持久化写入（整条覆盖） */
  put(key: string, value: Entry): Promise<void>
  /** 持久化删除；返回该 key 是否原本存在 */
  delete(key: string): Promise<boolean>
  /** 快照迭代器：[key, entry] 全量遍历 */
  entries(): IterableIterator<[string, Entry]>
  /** 当前记录数 */
  readonly size: number
}

/** 新条目草稿（id / 时间戳 / 归档标记由存储层生成） */
export interface EntryDraft {
  kind: EntryKind
  /** L1 精确覆盖键（可选的显式身份） */
  key?: string
  title: string
  body: string
  tags?: string[]
  /**
   * 检索别名（2026-10-13 重做）：这条记忆**可能被怎么问**的同义表述。
   * 写入时给出；命中已有条目（key 覆盖 / 标题合并）时的合并策略见 `remember` 内注释。
   */
  aliases?: string[]
  /**
   * 情境形状（v0.16.0）：这条经验**在什么形状的情境下该被取出**（与 aliases 同形：
   * 新建时写入，命中已有条目时按下方合并策略处理）。
   */
  cue?: string[]
  /** global 或 workspaceId */
  scope: string
  level: TimelineLevel | null
  bucket: string | null
  source?: Entry['source']
  /** summary → 原始条目 id 列表（T6 压缩产物，规格 §2.1） */
  archiveRef?: string[]
  /**
   * 证据引用（v0.25.0）：这条记忆的原始出处坐标。
   *
   * **合并路径按并集累积**（同一结论可能有多个出处，丢掉就是丢证据）；新建路径原样写入。
   * 上限 `MAX_EVIDENCE_REFS`：证据是坐标不是日志，超量说明写入侧在乱塞。
   */
  evidenceRefs?: Entry['evidenceRefs']
  /**
   * 来源实体引用（v0.35 · 方案 §5.2）：`SOURCE-0001` 形态的 id 列表。
   *
   * 与 `evidenceRefs` 的分工：那个是坐标字符串（消息 / 压缩块的精确位置），
   * 这个连到**可复用的来源对象**。只在新建时写入；`update` 不改它（沿用原值）。
   */
  sourceIds?: Entry['sourceIds']
  /**
   * 敏感分级（v0.47 · 方案 §11.2）：**只在新建时生效**（与 `subject` / `memType` 同形）。
   *
   * 不填就不写这个键（未标注 ≠ `L0`，无损 JSON 纪律）；命中已有条目时保留原标注——
   * 显式纠正走 `update({ sensitivity })`。
   */
  sensitivity?: Entry['sensitivity']
  /**
   * 角色归属（v0.5）：**只在新建时生效**——命中已有条目（key 覆盖 / 标题合并）时
   * 保留原条目的归属，写入不得静默转移分区（转移需要显式路径，本轮不提供）。
   */
  role?: string
  /**
   * 主体层（v0.13.0）：条目**关于谁**（`self` / `master`；不设 = 通用）。
   *
   * 与 `role` 同形的一点：**只在新建时生效**——命中已有条目（key 覆盖 / 标题合并）
   * 时保留原标注，写入不得静默转移（防「我以为标上了、其实把别人的标注抹了」）。
   * 与 `role` 刻意不同的一点：显式纠正走 `update({ subject })`（见 subject.ts 决定 3）。
   */
  subject?: Subject
  /**
   * 内容分类（v0.26.0 · 方案 §3.1 七类）：**只在新建时生效**。
   *
   * 与 `subject` 同形（合并路径保留原归类，写入不得静默改判）：两条不同内容的记忆
   * 因标题相同合并时，「首要归类」保留先到者，冲突由正文承载。显式纠正走
   * `update({ memType })`。
   */
  memType?: MemType
  /**
   * 空间归属（v0.27.0 · 方案 §3.2 四空间）：**只在新建时生效**（与 `subject` / `memType`
   * 同形——合并路径保留先到者，写入不得静默改归属）。显式纠正走 `update({ space })`。
   */
  space?: Space
  /**
   * 生命周期状态（v0.27.0）：**只在新建时生效**——候选区的典型用法就是
   * `remember({ status: 'pending' })` 先落库、审核后 `update({ status: '' })` 转常态。
   * ⚠ 合并路径**必须**保留先到者的状态：一条待审核的草稿撞上同名正式条目时，
   * 不能因为「又写了一次」就把草稿标成正式。
   */
  status?: EntryStatus
  /**
   * 执行位置·领域（v0.23.0）：这条记忆是在**哪个项目**里得到的（`alice` / `pp`；不设 = 通用）。
   *
   * 与 `subject` 同形：**只在新建时生效**——命中已有条目（key 覆盖 / 标题合并）时保留原标注。
   * 理由：合并路径下两条记忆可能来自不同项目，静默覆盖会把「这个项目的结论」变成
   * 「那个项目的」（反之亦然），而一个字段放不下两条归属 ⇒ 保留先到者，冲突由正文承载。
   * 显式纠正 / 清除走 `update({ project })`。
   */
  project?: string
  /**
   * 执行位置·节点（v0.23.0）：这条记忆是在**哪个任务**里得到的。
   *
   * **只在 `project` 内唯一** ⇒ 写入时给 `taskId` 必须同时给 `project`（工具层已 fail-loud）。
   * 同形理由同 `project`：只在新建时生效，显式纠正走 `update({ taskId })`。
   */
  taskId?: string
  /**
   * 约定状态（v0.14.0）：事项**是否已被共同建立**（`established` / `proposed` / `scoped`；
   * 不设 = 未标注）。与 `subject` 同形：**只在新建时生效**，命中已有条目时保留原标注；
   * 显式纠正走 `update({ grounding })`。
   *
   * ⚠ 写入纪律（本维度的价值全在这里）：**我自己提出、主人未回应的方案，写记忆时
   * 必须标 `proposed`**——否则它会被未来的我当成「主人说过的」而当授权用。
   * 详见 `src/grounding.ts` 文件头（含论文读数与「刻意不做强制门」的理由）。
   */
  grounding?: Grounding
  /**
   * 时效维（v0.15.0）：复查死线（`YYYY-MM-DD`，UTC 日）。
   *
   * 写入侧接受相对写法（`+7d` / `+2w`），由**工具层**在写入时固化成绝对日期
   * ——存储层只收绝对日期，不留相对值（否则「何时到期」会随「何时读取」漂移）。
   * 与 subject / grounding 同形：**只在新建时生效**，命中已有条目（key 覆盖 / 标题合并）
   * 时保留原死线；显式续期 / 清除走 `update({ reviewAfter })`。
   */
  reviewAfter?: string
  /** 时效维（v0.15.0）：观察条件（1–8 条短句，在等什么新信息）——只在新建时生效，理由同 `reviewAfter`。 */
  watchFor?: string[]
  /**
   * 生效时间（v0.24.0）：这条结论**从何时开始成立**（`YYYY-MM-DD`）。
   *
   * 与 subject / grounding / reviewAfter 同形：**只在新建时生效**——命中已有条目
   * （key 覆盖 / 标题合并）时保留原生效时间。理由：合并进来的那段是「同一件事的新说法」，
   * 它并没有改变「这件事从何开始为真」；静默覆盖会把原有时间线改掉。
   * 显式纠正走 `update({ validAfter })`。
   *
   * ⚠ 无默认值：不给 = **不知道**（不是「等于 createdAt」——理由见 `types.ts::Entry.validAfter`）。
   */
  validAfter?: string
  /** 事件时间（v0.38 · 方案 §9.3）：这条描述的事情本身何时发生；无默认值（不给 = 不知道）。 */
  occurredAt?: string
  /** 失效时刻（v0.38 · 方案 §9.3）：这条到何时不再成立；无默认值（不给 = 不知道，不等于「永久有效」）。 */
  expiry?: string
  /**
   * 来源类型（v0.21.0）：这条记忆的**信息从哪来**（`master` / `web` / `self` / `measured`）。
   *
   * 与 `subject` / `grounding` 同形：**只在新建时生效**——命中已有条目（key 覆盖 / 标题
   * 合并）时保留原标注。理由：合并路径下两条来源可能不同（比如原条是主人说的、新写的是
   * 我从网页读的），静默覆盖会把「主人说的」降级成「外部」或反过来；两条来源都该留，
   * 但一个字段放不下 ⇒ 保留原值（先到者），冲突由正文承载。显式纠正走 `update({ provenance })`。
   */
  provenance?: Provenance
  /** 写入者溯源（v0.5）：新建时记录，后续修订不覆盖（保留「谁创建」） */
  author?: Entry['author']
}

/** 条目更新补丁（按 id 定位，缺省字段不动） */
export interface EntryPatch {
  title?: string
  body?: string
  tags?: string[]
  /** 检索别名整体替换（2026-10-13 重做；与 `tags` 同语义——给了就整体替换） */
  aliases?: string[]
  /** 情境形状整体替换（v0.16.0；与 `aliases` 同语义——给了就整体替换） */
  cue?: string[]
  /**
   * 修订留痕（v0.9）：由工具层算好的**完整** revisions 数组。
   * 存储层不实现截断策略（避免「谁算上限」两处各算——判据单一真源）。
   */
  revisions?: Entry['revisions']
  /**
   * 主体层（v0.13.0）——**显式转移路径**，三态：
   * `undefined` = 不动 / `null` = 清除回通用 / 值 = 设置。
   *
   * 为什么这里**允许**转移（而 role 不允许，见 I10）：role 转移会改变**可见范围**
   * （安全后果），subject 转移只改**语义标记** ⇒ 无安全后果。而若禁止转移，
   * 几百条历史记忆永远无法标注，这个维度等于白建。
   * 本条反对的只是**静默**转移：不给该字段就绝不动它。
   */
  subject?: Subject | null
  /**
   * 内容分类（v0.26.0）——显式改判 / 清除路径，三态同 `subject`：
   * `undefined` = 不动 / `null` = 清除回未分类 / 值 = 设置。
   *
   * 为什么需要这条路径：七类里「程序 / 项目 / 关系」在存量条目里大量存在，
   * 不允许事后改判，等于让几千条历史记忆永远停在未分类。
   */
  memType?: MemType | null
  /**
   * 空间归属（v0.27.0）——显式改归属 / 清除路径，三态同 `subject`：
   * `undefined` = 不动 / `null` = 清除回未标注 / 值 = 设置。
   */
  space?: Space | null
  /**
   * 生命周期状态（v0.27.0）——三态：`undefined` = 不动 / `null` = 清除回常态
   * （= 审核通过）/ 值 = 设为 `pending` 或 `disputed`。
   * ⚠ 它**不能**把条目设成 archived / deleted：那两态走 `forget`（会写归档时间与原因），
   * 绕过它会造出「archived 但没有归档理由」的半成品。
   */
  status?: EntryStatus | null
  /**
   * 执行位置（v0.23.0）——显式转移 / 清除路径，三态同 `subject`：
   * `undefined` = 不动 / `null` = 清除 / 值 = 设置。
   *
   * ⚠ **清 `project` 会连带清 `taskId`**（任务 id 无项目归属则无法定位，留着是悬空指针）。
   * 只清 `taskId` 则不动 `project`。这条级联规则住在这里，消费者不要各写一遍。
   */
  project?: string | null
  /** 执行位置（v0.23.0）——显式转移 / 清除路径，三态同 `subject`；清它不动 `project`。 */
  taskId?: string | null
  /**
   * 约定状态（v0.14.0）——显式转移路径，三态同 `subject`：
   * `undefined` = 不动 / `null` = 清除回**未标注** / 值 = 设置。
   *
   * 允许转移的理由同 subject（只改标记、不改可见性）；且**必须**允许——
   * 存量条目要回填 `proposed`，若禁止转移则回填无路可走。
   */
  grounding?: Grounding | null
  /**
   * 时效维（v0.15.0）——显式续期 / 清除路径，三态同 `subject` / `grounding`：
   * `undefined` = 不动 / `null` = 清除（不再跟踪）/ 值 = 设置（`YYYY-MM-DD`）。
   *
   * 为什么必须允许转移：**到期后的动作链**是「核实 → update 改内容 + 续新死线（或清除）」
   * ——若禁止转移，死线一旦过期就永远卡在过期态，标记会天天亮而无法消除。
   */
  reviewAfter?: string | null
  /** 时效维（v0.15.0）——观察条件整体替换，三态同 `reviewAfter`（`null` = 清空）。 */
  watchFor?: string[] | null
  /**
   * 生效时间（v0.24.0）——显式纠正 / 清除路径，三态同 `reviewAfter`：
   * `undefined` = 不动 / `null` = 清除（回到「不知道」）/ 值 = 设置（`YYYY-MM-DD`）。
   *
   * 为什么必须允许转移：存量条目写入时还没有这个字段，而「这件事从何时开始为真」
   * 是我**事后仍能判断**的事实（无需当时在场）——禁止转移等于让几百条存量永远补不上。
   */
  validAfter?: string | null
  /** 事件时间（v0.38）：`null` = 清除回「不知道」 */
  occurredAt?: string | null
  /** 失效时刻（v0.38）：`null` = 清除回「不知道」 */
  expiry?: string | null
  /**
   * 替代关系（v0.24.0）——**唯一写入口是 `memory_supersede`**，`update` 工具不暴露。
   *
   * 三态同 subject：`undefined` = 不动 / `null` = 清除 / 值 = 设置。
   * ⚠ 刻意**不在工具面开**：这两个字段是**成对**的（`A.supersededBy=B` ⇔ `B.supersedes∋A`），
   * 只有同时写两侧才可信。开成单侧可写 ⇒ 库里迟早出现「只标了一侧」的边，
   * 而单向边在审计时读作「这条已被替代」（真）却查不到「被谁替代」（丢了）。
   * 存储层保留三态，是为了让 `memory_supersede` 与将来的迁移脚本共用一条写路径。
   */
  supersededBy?: string | null
  /** 替代关系（v0.24.0）——整体替换，三态同 `supersededBy`（`null` 或空数组 = 清空）。 */
  supersedes?: string[] | null
  /**
   * 来源类型（v0.21.0）——显式纠正 / 回填路径，三态同 `subject`：
   * `undefined` = 不动 / `null` = 清除回**未标注** / 值 = 设置。
   *
   * 为什么允许转移：与 `grounding` 同理——存量条目要回填（写的时候没这个字段），
   * 若禁止转移则回填无路可走，这个维度等于白建。
   */
  provenance?: Provenance | null
}

/** 存储层统计（memory_stats 工具用） */
export interface MemoryStats {
  total: number
  byKind: Partial<Record<EntryKind, number>>
  byLevel: Partial<Record<TimelineLevel, number>>
  bucketCounts: Record<string, number>
  archiveCount: number
}

/**
 * key 编码：<scope>:<kind>:<id>。
 * domain（agent-memory）已是命名空间，表内 key 不再重复前缀（队长定稿，规格 §2.2 取证结论）。
 */
export function memoryKey(scope: string, kind: EntryKind, id: string): string {
  return `${scope}:${kind}:${id}`
}

/** title 归一化：去首尾空白、折叠连续空白、小写（L2/L3 查重指纹的输入） */
export function normalizeTitle(title: string): string {
  return title.trim().replace(/\s+/g, ' ').toLowerCase()
}

/** title 确定性指纹：FNV-1a 32bit → hex（L2/L3 查重用） */
export function titleFingerprint(title: string): string {
  let hash = 0x811c9dc5
  const normalized = normalizeTitle(title)
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16)
}

/**
 * 记忆存储：包装一张 kv 表，提供条目 CRUD 与去重合并。
 * 所有单条定位按 (scope, id)（工具契约只有 id）；去重查重按 scope 内扫描
 * （v1 条目量小，全量内存过滤可接受，规格 §2.2 明示）。
 */
export class MemoryStore {
  constructor(private readonly kv: KvLike) {}

  /** 按 (scope, id) 读单条（跨 kind 扫描；不存在返回 undefined） */
  get(scope: string, id: string): Entry | undefined {
    for (const [, entry] of this.kv.entries()) {
      if (entry.scope !== scope || entry.id !== id) continue
      return { ...entry }
    }
    return undefined
  }

  /** 枚举存储中出现的所有 scope（周期补压等无 exec 上下文路径用；含 global） */
  scopes(): string[] {
    const set = new Set<string>()
    for (const [, entry] of this.kv.entries()) set.add(entry.scope)
    return [...set]
  }

  /**
   * 当前 scope 全量条目（快照拷贝，防止外部误改存储对象；可含归档）
   *
   * ⚠ 两道跳过判据，**语义不同但目的一致**（v0.22.1 · 2026-11-12）：
   * - `archived`：「这条曾经活跃，现在不活跃了」
   * - `COLD_CHECKPOINT_TAG`：「这条**生来**就是冷数据」——压缩检查点在落库到时间桶归档
   *   之间有一段窗口期是 `archived:false`，而整段会话摘要包含几乎所有查询词 ⇒ 它会以
   *   「容器」形态霸占榜首（实测 27KB 那条在三个不相关查询里排第 1/第 2/第 2）。
   *   核对级放在这里而不是打分里：**长度归一路线 2026-10-27 已试过、v0.18 样本外证伪退役**。
   * 两者互补无缝隙：归档后靠前者挡，归档前靠后者挡 ⇒ 消掉了「周期摘要跑没跑」的时间依赖。
   * 回查不受影响：`get()` 不经本方法；显式 `includeArchive:true` 一律放行。
   */
  list(scope: string, opts: { includeArchive?: boolean } = {}): Entry[] {
    const out: Entry[] = []
    for (const [, entry] of this.kv.entries()) {
      if (entry.scope !== scope) continue
      if (!opts.includeArchive && (entry.archived || isReadSideSkipTagged(entry))) continue
      out.push({ ...entry })
    }
    return out
  }

  /**
   * remember 主入口：查重 → 更新不新增。
   * - L1（带 key）：(scope, key) 精确匹配 → updated（精确覆盖语义）
   * - L2/L3（knowledge/episodic）：title 归一化指纹匹配 → merged（标签并集 + 正文追加）
   * - 无命中 → created（新建条目）
   */
  async remember(draft: EntryDraft): Promise<RememberResult> {
    const now = new Date().toISOString()
    const { scope, kind } = draft

    // L1：key 精确覆盖（key 即显式身份，同 (scope, key) 视为同一槽位）
    if (draft.key !== undefined) {
      const existing = this.findByKey(scope, draft.key)
      if (existing !== undefined) {
        const updated: Entry = {
          ...existing,
          title: draft.title,
          body: draft.body,
          tags: draft.tags ?? [],
          ...(draft.aliases !== undefined ? { aliases: draft.aliases } : {}),
          ...(draft.cue !== undefined ? { cue: draft.cue } : {}),
          // 证据坐标与作者（2026-12-01 · lh-e503fb3c 缺口）：L1 覆盖是**整条内容替换**，
          // 坐标跟着新内容走——带就换新（不累积旧内容的位置），不带就保留原值。
          // 原实现只换 title/body/tags，服务通道后来接上的坐标与作者写不进来：
          // 实测 evolution-core 的固定槽位 `evolve-last-*` 证据字段恒为 null。
          ...(draft.evidenceRefs !== undefined ? (mergeEvidence(undefined, draft.evidenceRefs) ?? {}) : {}),
          ...(draft.author !== undefined ? { author: draft.author } : {}),
          updatedAt: now,
          accessedAt: now,
          ...(draft.source !== undefined ? { source: draft.source } : {}),
        }
        await this.kv.put(memoryKey(scope, existing.kind, existing.id), updated)
        return { id: existing.id, action: 'updated' }
      }
    }

    // L2/L3：title 指纹查重 → 合并（不新增条目）
    if (kind === 'knowledge' || kind === 'episodic') {
      const existing = this.findByTitleFingerprint(scope, kind, draft.title)
      if (existing !== undefined) {
        const merged = this.mergeEntry(existing, draft, now)
        await this.kv.put(memoryKey(scope, kind, existing.id), merged)
        return { id: existing.id, action: 'merged' }
      }
    }

    // 无命中：新建
    const entry: Entry = {
      id: randomUUID(),
      kind,
      key: draft.key,
      title: draft.title,
      body: draft.body,
      tags: draft.tags ?? [],
      ...(draft.aliases !== undefined ? { aliases: draft.aliases } : {}),
      ...(draft.cue !== undefined && draft.cue.length > 0 ? { cue: draft.cue } : {}),
      scope,
      createdAt: now,
      updatedAt: now,
      accessedAt: now,
      level: draft.level ?? null,
      bucket: draft.bucket ?? null,
      archived: false,
      ...(draft.source !== undefined ? { source: draft.source } : {}),
      ...(draft.archiveRef !== undefined ? { archiveRef: draft.archiveRef } : {}),
      ...(draft.role !== undefined ? { role: draft.role } : {}),
      ...(draft.subject !== undefined ? { subject: draft.subject } : {}),
      // 执行位置（v0.23.0）：只在新建时盖章（与 subject/grounding 同形，理由见
      // EntryDraft.project 注释）。两级不可拆——taskId 没有 project 时不落盘。
      ...(draft.project !== undefined ? { project: draft.project } : {}),
      ...(draft.project !== undefined && draft.taskId !== undefined ? { taskId: draft.taskId } : {}),
      ...(draft.grounding !== undefined ? { grounding: draft.grounding } : {}),
      // 时效维（v0.15.0）：只在新建时盖章——命中已有条目时保留原死线（防「我以为续了期、
      // 其实把别人的死线抹了」）。两个字段都只在**有值**时出现（无损 JSON 纪律）。
      ...(draft.reviewAfter !== undefined ? { reviewAfter: draft.reviewAfter } : {}),
      ...(draft.watchFor !== undefined && draft.watchFor.length > 0 ? { watchFor: draft.watchFor } : {}),
      // 生效时间（v0.24.0）：只在新建时盖章（与 reviewAfter 同形——命中已有条目时保留原值，
      // 理由见 EntryDraft.validAfter 注释）。只有**有值**时才出现（无损 JSON 纪律）。
      ...(draft.validAfter !== undefined ? { validAfter: draft.validAfter } : {}),
      ...(draft.occurredAt !== undefined ? { occurredAt: draft.occurredAt } : {}),
      ...(draft.expiry !== undefined ? { expiry: draft.expiry } : {}),
      // 来源类型（v0.21.0）：只在新建时盖章（与 subject/grounding 同形——合并路径保留原标注，
      // 理由见 EntryDraft.provenance 注释）。
      ...(draft.provenance !== undefined ? { provenance: draft.provenance } : {}),
      ...(draft.author !== undefined ? { author: draft.author } : {}),
      // 内容分类（v0.26.0）：只在新建时盖章（与 subject/grounding 同形——合并路径保留原归类）
      ...(draft.memType !== undefined ? { memType: draft.memType } : {}),
      // 空间归属与生命周期（v0.27.0）：同 memType——只在新建时盖章
      ...(draft.space !== undefined ? { space: draft.space } : {}),
      ...(draft.status !== undefined ? { status: draft.status } : {}),
      // 证据引用（v0.25.0）：新建路径原样写入（去重与上限在 mergeEvidence 一处实现）
      ...(mergeEvidence(undefined, draft.evidenceRefs) ?? {}),
      // 来源实体引用（v0.35 · 方案 §5.2）：去空去重后写入；全空 ⇒ 不写这个键
      // （S5「不给 sourceIds 时逐位相同」——不写键与写空数组不是一回事，旧判定会看出差异）
      ...(sourceIdsOf(draft.sourceIds) ?? {}),
      // 敏感分级（v0.47 · 方案 §11.2）：只在**有值**时写入（未标注不写键——不猜成 L0）
      ...(draft.sensitivity !== undefined ? { sensitivity: draft.sensitivity } : {}),
    }
    await this.kv.put(memoryKey(scope, kind, entry.id), entry)
    return { id: entry.id, action: 'created' }
  }

  /** 按 (scope, id) 更新：缺省字段不动，时间戳刷新；不存在返回 undefined */
  async update(scope: string, id: string, patch: EntryPatch): Promise<Entry | undefined> {
    const existing = this.get(scope, id)
    if (existing === undefined) return undefined
    const now = new Date().toISOString()
    const updated: Entry = {
      ...existing,
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.body !== undefined ? { body: patch.body } : {}),
      ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
      ...(patch.aliases !== undefined ? { aliases: patch.aliases } : {}),
      ...(patch.cue !== undefined ? { cue: patch.cue } : {}),
      ...(patch.revisions !== undefined ? { revisions: patch.revisions } : {}),
      updatedAt: now,
      accessedAt: now,
    }
    // 主体层显式转移 / 清除（v0.13.0）：三态见 EntryPatch.subject。
    // 用 delete 而非置 undefined——条目是 JSON 落盘，留 `subject: undefined` 会让
    // 「通用层」在存储里出现**第二种表示**（字段存在但值为 undefined）⇒ 两个真源。
    if (patch.subject !== undefined) {
      if (patch.subject === null) delete updated.subject
      else updated.subject = patch.subject
    }
    // 执行位置显式转移 / 清除（v0.23.0）：三态同 subject（见 EntryPatch.project）。
    // ⚠ 级联：清 project 必须连带清 taskId——任务 id 没有项目归属就成了悬空指针
    //（会出现在「按 taskId 查得到、但不知道该属于谁」的状态里）。
    if (patch.project !== undefined) {
      if (patch.project === null) {
        delete updated.project
        delete updated.taskId
      } else {
        updated.project = patch.project
      }
    }
    if (patch.taskId !== undefined) {
      if (patch.taskId === null) delete updated.taskId
      else updated.taskId = patch.taskId
    }
    // 约定状态显式转移 / 清除（v0.14.0）：三态同 subject（见 EntryPatch.grounding）。
    // 存量回填 `proposed` 走的就是这条路径——本维度若不回填，保护等于没有。
    if (patch.grounding !== undefined) {
      if (patch.grounding === null) delete updated.grounding
      else updated.grounding = patch.grounding
    }
    // 内容分类显式改判 / 清除（v0.26.0）：三态同 subject。
    // 存量改判（几千条历史记忆停在未分类）走的就是这条路径。
    if (patch.memType !== undefined) {
      if (patch.memType === null) delete updated.memType
      else updated.memType = patch.memType
    }
    // 空间归属 / 生命周期显式改判（v0.27.0）：三态同 subject。
    // `status: null` = 审核通过（回常态），这是候选区的唯一出口。
    if (patch.space !== undefined) {
      if (patch.space === null) delete updated.space
      else updated.space = patch.space
    }
    if (patch.status !== undefined) {
      if (patch.status === null) delete updated.status
      else updated.status = patch.status
    }
    // 时效维显式续期 / 清除（v0.15.0）：三态同 subject（见 EntryPatch.reviewAfter）。
    // 这条路径承载「到期后的动作链」——核实完再 update 续死线或清除，否则标记永远消不掉。
    if (patch.reviewAfter !== undefined) {
      if (patch.reviewAfter === null) delete updated.reviewAfter
      else updated.reviewAfter = patch.reviewAfter
    }
    if (patch.watchFor !== undefined) {
      if (patch.watchFor === null || patch.watchFor.length === 0) delete updated.watchFor
      else updated.watchFor = patch.watchFor
    }
    // 来源类型显式转移 / 清除（v0.21.0）：三态同 subject / grounding。
    // 存量回填（写的时候还没有这个字段）走的就是这条路径。
    if (patch.provenance !== undefined) {
      if (patch.provenance === null) delete updated.provenance
      else updated.provenance = patch.provenance
    }
    // 生效时间显式纠正 / 清除（v0.24.0）：三态同 reviewAfter。
    // 存量回填（写的时候还没有这个字段）走的就是这条路径。
    if (patch.validAfter !== undefined) {
      if (patch.validAfter === null) delete updated.validAfter
      else updated.validAfter = patch.validAfter
    }
    if (patch.occurredAt !== undefined) {
      if (patch.occurredAt === null) delete updated.occurredAt
      else updated.occurredAt = patch.occurredAt
    }
    if (patch.expiry !== undefined) {
      if (patch.expiry === null) delete updated.expiry
      else updated.expiry = patch.expiry
    }
    // 替代关系（v0.24.0）：三态同 subject。**唯一写入口是 memory_supersede**——
    // 存储层保留三态是为了让那条成对写路径与将来的迁移脚本共用一条路（见 EntryPatch 注释）。
    // ⚠ 用 delete 而非置 undefined：条目是 JSON 落盘，留 `supersededBy: undefined`
    // 会让「未被替代」在存储里出现第二种表示（字段存在但值为 undefined）⇒ 两个真源。
    if (patch.supersededBy !== undefined) {
      if (patch.supersededBy === null) delete updated.supersededBy
      else updated.supersededBy = patch.supersededBy
    }
    if (patch.supersedes !== undefined) {
      if (patch.supersedes === null || patch.supersedes.length === 0) delete updated.supersedes
      else updated.supersedes = patch.supersedes
    }
    await this.kv.put(memoryKey(scope, existing.kind, id), updated)
    return { ...updated }
  }

  /**
   * 归档（软删除）：置 archived，不进活跃检索；**因果记入 `archival`**（v0.21.0）。
   *
   * ## 为什么改签名（v0.21.0）
   *
   * 旧形态 `forget(scope, id, reason?)` 把原因写进 `source.reason`——那是**字段语义错配**：
   * `source` 该答「这条从哪来」，归档原因答「这条怎么没了」。代价不是难看，是**无法按类型
   * 查询**：自由文本没法回答「我引用的那条是被证伪了还是被合并了」，而这两者对引用方的处置
   * 完全相反（前者必须撤、后者内容还在只是换了位置）。
   *
   * ## 关于 `reasonType` 缺省 `'unspecified'`
   *
   * 这不是「替我做断言」的默认值（AGENTS.md §1.3 禁的是那个），而是**「未判断」的显式表示**
   * ——与 `grounding` 缺省 = 未标注同一立场。真实调用方应当给明确值：`forget` 工具要求
   * 调用者填；`memory_merge` 内部传 `merged`；`timeline` 压缩传 `merged`。
   *
   * @param opts.reasonType - 归档原因类型；缺省 `'unspecified'`（= 未判断）
   * @param opts.reason - 人类可读详情（可选，类型之外的补充）
   */
  async forget(
    scope: string,
    id: string,
    opts: { reason?: string; reasonType?: ArchiveReasonType } = {},
  ): Promise<Entry | undefined> {
    // 运行时守卫（v0.21.0）：第三参数从「字符串 reason」改成了对象。纯 JS 调用方传旧形态
    // **不会编译报错**，而字符串的 `.reason` 是 undefined ⇒ 静默丢掉原因、`reasonType`
    // 退化成 `unspecified`。静默降级正是本维度要防的失败（「我判断过」与「我传错了形态」
    // 在库里同形），故此处 fail-loud 而不做兼容。
    if (typeof opts === 'string') {
      throw new Error(
        'forget: 第三参数已改为对象（v0.21.0）——请传 { reason, reasonType }。'
        + '旧形态的字符串会被静默当成「没有原因类型」，故此处报错而不是兼容。',
      )
    }
    const existing = this.get(scope, id)
    if (existing === undefined) return undefined
    const now = new Date().toISOString()
    const trimmedReason = typeof opts.reason === 'string' ? opts.reason.trim() : ''
    const archived: Entry = {
      ...existing,
      archived: true,
      updatedAt: now,
      // 平级标量而非嵌套对象（理由见 types.ts::Entry.archivedReasonType 的注释：
      // 本仓 schema DSL 的 required 只支持字段级，嵌套对象会被归一化改形）。
      archivedReasonType: opts.reasonType ?? 'unspecified',
      ...(trimmedReason.length > 0 ? { archivedReason: trimmedReason } : {}),
    }
    await this.kv.put(memoryKey(scope, existing.kind, id), archived)
    return { ...archived }
  }

  /** 硬删除（压缩/清理路径使用）；返回该条目是否原本存在 */
  async remove(scope: string, id: string): Promise<boolean> {
    const existing = this.get(scope, id)
    if (existing === undefined) return false
    return this.kv.delete(memoryKey(scope, existing.kind, id))
  }

  /**
   * 统计（memory_stats 工具用）：按 kind/level/bucket/归档计数。
   * v0.5：委托 `statsOf(entries)`——工具层可先按角色视野过滤再统计（同一判据，勿两处各算）。
   */
  stats(scope: string): MemoryStats {
    return statsOf(this.list(scope, { includeArchive: true }))
  }

  /** (scope, key) 精确匹配活跃条目（L1 查重） */
  private findByKey(scope: string, key: string): Entry | undefined {
    for (const [, entry] of this.kv.entries()) {
      if (entry.scope !== scope || entry.key !== key || entry.archived) continue
      return entry
    }
    return undefined
  }

  /** (scope, kind, title指纹) 匹配活跃条目（L2/L3 查重） */
  private findByTitleFingerprint(scope: string, kind: EntryKind, title: string): Entry | undefined {
    const fingerprint = titleFingerprint(title)
    for (const [, entry] of this.kv.entries()) {
      if (entry.scope !== scope || entry.kind !== kind || entry.archived) continue
      if (titleFingerprint(entry.title) === fingerprint) return entry
    }
    return undefined
  }

  /**
   * 合并语义：标签并集 + **别名并集** + 正文追加（正文相同则不重复追加），保留原 id/createdAt。
   *
   * 别名并集（2026-10-13 重做）：与 tags 同一策略——并入而非替换。**不并会丢**：
   * 合并路径（同标题指纹）会保留原条目，若只取 draft 的别名，原条目已有的检索入口就消失了，
   * 而「同一条记忆的多种问法」正是合并场景下最该累积的东西。
   */
  private mergeEntry(existing: Entry, draft: EntryDraft, now: string): Entry {
    const tags = [...new Set([...existing.tags, ...(draft.tags ?? [])])]
    const aliases = [...new Set([...(existing.aliases ?? []), ...(draft.aliases ?? [])])]
    // cue 与 aliases 同一策略（并入而非替换）：合并路径会保留原条目，若只取 draft 的 cue，
    // 原条目已有的「情境入口」就消失了——而同一教训适用的情境形状多条并存才是常态。
    const cue = [...new Set([...(existing.cue ?? []), ...(draft.cue ?? [])])]
    const body = existing.body.trim() === draft.body.trim()
      ? existing.body
      : `${existing.body}\n\n${draft.body}`
    return {
      ...existing,
      title: draft.title,
      body,
      tags,
      ...(aliases.length > 0 ? { aliases } : {}),
      ...(cue.length > 0 ? { cue } : {}),
      // 证据引用（v0.25.0）：合并路径按**并集**累积——同一结论可能有多个出处，
      // 只留 draft 的会让原条目的出处消失（那等于把证据丢了）。
      ...(mergeEvidence(existing.evidenceRefs, draft.evidenceRefs) ?? {}),
      updatedAt: now,
      accessedAt: now,
      ...(draft.source !== undefined ? { source: draft.source } : {}),
    }
  }
}

/** 单条记忆最多保留几条证据引用（证据是坐标，不是日志；超量说明写入侧在乱塞） */
export const MAX_EVIDENCE_REFS = 8

/**
 * 合并证据引用（v0.25.0 合并路径）。
 *
 * 按**并集**累积：同一结论可能有多个出处，只留新来的会让原条目的出处消失（那等于丢证据）。
 * 身份判据是编码串本身——同一条证据（同类型 + 同坐标）只留一份；
 * 采集时刻不进编码（同一位置的两次采集是同一条证据，不该占两个位置）。
 * @param existing - 既有条目上的引用
 * @param incoming - 本次写入给出的引用
 * @returns 需要写进条目的补丁对象；两侧都空时返回 undefined（不产生空字段）
 */
export function mergeEvidence(
  existing: readonly string[] | undefined,
  incoming: readonly string[] | undefined,
): { evidenceRefs: string[] } | undefined {
  const out: string[] = []
  const seen = new Set<string>()
  for (const ref of [...(existing ?? []), ...(incoming ?? [])]) {
    if (typeof ref !== 'string' || ref === '') continue
    if (seen.has(ref)) continue
    seen.add(ref)
    out.push(ref)
    if (out.length >= MAX_EVIDENCE_REFS) break
  }
  return out.length > 0 ? { evidenceRefs: out } : undefined
}

/**
 * 来源实体引用归一（v0.35 · 方案 §5.2）：去空白、去重、保序。
 *
 * 全空时返回 `undefined`——**不写这个键**。S5 要求「不给 `sourceIds` 时逐位相同」，
 * 而「不写键」与「写空数组」在既有判定里是两种形状（前者逐字节不变，后者多一个空数组）。
 */
export function sourceIdsOf(incoming: readonly string[] | undefined): { sourceIds: string[] } | undefined {
  const out: string[] = []
  const seen = new Set<string>()
  for (const id of incoming ?? []) {
    if (typeof id !== 'string') continue
    const trimmed = id.trim()
    if (trimmed === '') continue
    if (seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out.length > 0 ? { sourceIds: out } : undefined
}

/**
 * 条目集合统计（v0.5 抽出为纯函数）：
 * 供 `MemoryStore.stats`（全量）与工具层「先按角色视野过滤再统计」共用同一判据。
 * @param entries - 候选条目（含归档也计入 total/archiveCount）
 */
export function statsOf(entries: readonly Entry[]): MemoryStats {
  const byKind: Partial<Record<EntryKind, number>> = {}
  const byLevel: Partial<Record<TimelineLevel, number>> = {}
  const bucketCounts: Record<string, number> = {}
  let archiveCount = 0
  let total = 0
  for (const entry of entries) {
    total += 1
    byKind[entry.kind] = (byKind[entry.kind] ?? 0) + 1
    if (entry.level !== null) byLevel[entry.level] = (byLevel[entry.level] ?? 0) + 1
    if (entry.bucket !== null) bucketCounts[entry.bucket] = (bucketCounts[entry.bucket] ?? 0) + 1
    if (entry.archived) archiveCount += 1
  }
  return { total, byKind, byLevel, bucketCounts, archiveCount }
}
