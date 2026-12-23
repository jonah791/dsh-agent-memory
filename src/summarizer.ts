/**
 * LLM 直调总结（IMPLEMENTATION.md §3 / DESIGN.md §十）
 *
 * 记忆压缩走 summarizeWithLlm 模式（参考 dsh-agent-compact/src/summarizer.ts）：
 * - ctx.llm.stream() 直调（不打断 agent 当前轮次、不依赖 KV cache——输入是文本可控的记忆条目）
 * - BlockAssembler 增量组装 + finishError 失败映射（error/aborted 原样抛；max-tokens 仅限一次加倍预算重试）
 * - text-only 投影（拒绝图像输出）+ usage 透传
 *
 * 路由解析（与 compact 一致的三级回退）：
 * 1. 插件配置（SummarizerConfig.provider/model，显式优先）
 * 2. 当前会话请求路由（agent.session.requestHeader()，跟随 agent 正在用的模型）
 * 3. 均无 → fail loud 抛错（绝不静默降级）
 */

import type { Context } from '@deepseek-ai/cordis'
import { BlockAssembler, LlmError, contentHasImage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type {
  ContentBlock, FinishReason, GenerateOptions, Message, TokenUsage,
} from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CompressionLevel, SummarizeInput } from './timeline.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'dsh-agent-memory': { kind: 'dsh-agent-memory' }
  }
}

/** 直调配置：provider/model 均可留空走会话路由；maxTokens 缺省 32000 */
export interface SummarizerConfig {
  /** 显式 provider 路由；空字符串 = 跟随会话当前路由 */
  provider: string
  /** 显式 model；空字符串 = 跟随会话当前路由 */
  model: string
  /** 输出 token 上限 */
  maxTokens?: number
  /** 概要正文长度上限（字符，v0.8.1）；缺省 DEFAULT_SUMMARY_MAX_CHARS（6000） */
  summaryMaxChars?: number
}

/** 直调结果：概要正文 + 实际路由 + token 用量 */
export interface MemorySummaryResult {
  body: string
  provider: string
  model: string
  maxTokens?: number
  /** Provider 上报的本次调用用量（缓存读/写等） */
  usage?: TokenUsage
}

/** 输出 token 缺省上限（与宿主实际配置 32000 对齐；2026-12-23 真实概要分段复放证明
 *  16000 会被内部推理耗尽，正文 0 字即 MAX_TOKENS，并非内容太长）。 */
const DEFAULT_MAX_TOKENS = 32000
/** MAX_TOKENS 恢复的绝对上限：一次翻倍不得越过它（模型上下文窗口不等于输出窗口）。 */
export const MAX_SUMMARY_TOKEN_RETRY_CAP = 100000

/**
 * 概要正文缺省长度上限（**字符**，v0.8.1）——提示词里的硬约束。
 *
 * 为什么必须有上限（2026-09-15 实测）：原料常是**已成概要的检查点**（09-13 是 9 条/39,375 字符，
 * 09-14 是 19 条/76,646 字符）。提示词此前只说「信息无损」而无长度约束 ⇒ 模型倾向搬运原文 ⇒
 * 输出触顶 16,000 token 被 `finishError` fail-closed ⇒ **整份概要作废、那个桶永远压不出来**。
 * 上限的正当性：概要是**导航层**，原料冷归档（`archiveRef` 可深挖）——无损性由原料保证，不必由概要保证。
 * **取值依据（v0.11.6 修订）**：原取「既有日概要正文中位 6,003 字符（31 条实测）」——
 * 那是个**循环论证**：那批中位数本身就是「无约束时期模型自然长度」的产物，
 * 拿它当上限等于**不约束**（概要继续超预算，实测月概要 39,842 字 = 该值的 6.6 倍）。
 *
 * 真正的依据来自实测的重压读数（2026-09-27）：**预算 6000 ⇒ 交卷 6003**（贴着写），
 * 即「预算 → 产出」近似 **1:1**。要产出落在 `audit.summary_max_chars(6000)` 之内，
 * 预算就该设 ~4000（留出模型超写的余量）。
 * ⇒ 4000 与 `timeline.DEFAULT_RECOMPRESS_MAX_CHARS(4000)` 取齐：**首压与重压同一把尺子**。
 * token 侧仍安全：4000 字 ≈ 6,000 token ≪ 32,000 缺省上限。
 */
export const DEFAULT_SUMMARY_MAX_CHARS = 4000

/** 层级显示名（提示词用，与 timeline.ts 的 LEVEL_LABEL 保持同文案） */
const LEVEL_LABEL: Record<CompressionLevel, string> = {
  day: '日概要',
  week: '周概要',
  month: '月概要',
  year: '年概要',
}

/**
 * 构建总结提示词（纯函数，离线可测）。
 * 内容：任务说明 + 输出要求（含**长度上限**）+ 周记模板（仅 week 压缩注入）+ 原料条目清单。
 * @param input - 压缩入参（entries/level/bucket/range/weeklyTemplate）
 * @param maxChars - 正文长度上限（字符）；缺省 DEFAULT_SUMMARY_MAX_CHARS
 * @returns 单条 user 消息文本
 */
export function buildSummaryPrompt(input: SummarizeInput, maxChars: number = DEFAULT_SUMMARY_MAX_CHARS): string {
  const levelLabel = LEVEL_LABEL[input.level]
  // 逐次覆盖优先（v0.11.3）：重压要用比首次生成**更严**的尺子
  const limit = input.maxChars ?? maxChars
  const recompress = input.mode === 'recompress'
  const recompressPhase = recompress ? input.recompressPhase : undefined
  const lines: string[] = []
  if (recompress) {
    if (recompressPhase === 'segment') {
      // 自动分段重压：输入只是原概要的一个片段。不能沿用「整份概要」的说法，
      // 否则模型会试图补全没给它的上下文；也不能让它继续铺陈原文。
      lines.push(
        `你是一个长期记忆压缩引擎。下面是**已经超长**的${levelLabel}（时间范围：${input.range.label}）的一个分段原文，需要先把这一片段压成预算内的短摘要，供后续合并。`,
      )
      lines.push('请独立、忠实地压缩这个片段：保留其中的关键事实、决策、结论、数字、日期与引用，**删除铺陈、重复与细节**；不要补写片段没有给出的内容。')
      lines.push('它的原料条目已冷归档（概要自带 archiveRef 可深挖）⇒ **丢失细节是可接受的**：概要是导航层，不是存档。')
    } else if (recompressPhase === 'merge') {
      // 自动分段重压的合并步：entries 是同一概要的各段摘要，不是原始记忆条目。
      lines.push(
        `你是一个长期记忆压缩引擎。下面是同一份**已经超长**的${levelLabel}（时间范围：${input.range.label}）经分段压缩得到的 ${input.entries.length} 份摘要，需要合并为一份最终概要。`,
      )
      lines.push('请合并并去重：覆盖所有分段的关键事实、决策、结论、数字、日期、引用与未完成事项，按主题整理；不得只保留第一段，也不要添加分段摘要没有给出的内容。')
      lines.push('原料条目已冷归档（概要自带 archiveRef 可深挖）⇒ **丢失冗余细节是可接受的**：概要是导航层，不是存档。')
    } else {
      // 重压快路：输入是**一份已超预算的概要**（entries 只有它一条）。文案必须换——
      // 沿用「N 条原始记忆条目」的说法，模型会把它当原料继续铺陈细节，压完还是超预算。
      lines.push(
        `你是一个长期记忆压缩引擎。下面是一份**已经超长**的${levelLabel}（时间范围：${input.range.label}），需要重压到预算内。`,
      )
      lines.push('请把它压缩为一份**更短**的概要：保留关键事实、决策、结论、数字、日期与引用，**删除铺陈与细节**。')
      lines.push('它的原料条目已冷归档（概要自带 archiveRef 可深挖）⇒ **丢失细节是可接受的**：概要是导航层，不是存档。')
    }
  } else {
    lines.push(
      `你是一个长期记忆压缩引擎。下面是 ${input.entries.length} 条${levelLabel}的原始记忆条目（时间范围：${input.range.label}）。`,
    )
    lines.push('请将它们压缩为一份信息无损的概要，保留关键事实、决策、结论、数字、日期与引用，删除重复与琐碎细节。')
  }
  lines.push('')
  lines.push('输出要求：')
  lines.push('- 使用 Markdown，按主题分节或分点，条理清晰')
  lines.push('- 保留精确信息：日期、数字、文件路径、命令、结论原文')
  lines.push('- 若有未完成事项或待办，单独列出')
  lines.push(`- **正文不超过 ${limit} 字**：概要是**导航层**，原料条目已冷归档（可按 archiveRef 深挖），`)
  lines.push('  因此**不要逐字搬运原文**，也不要为追求「无损」而铺陈细节；超限会导致整份概要作废')
  lines.push('- 只输出概要正文本身，不要任何前言、解释或客套')
  // 重压不注入周记模板：结构在首压时已成型，再给模板只会诱导它把内容铺回去
  if (!recompress && input.level === 'week' && input.weeklyTemplate !== undefined && input.weeklyTemplate.trim().length > 0) {
    lines.push('')
    lines.push('周记模板（建议结构，可按实际内容取舍，无内容的小节省略）：')
    lines.push(input.weeklyTemplate.trim())
  }
  lines.push('')
  lines.push(recompress
    ? (recompressPhase === 'segment' ? '待重压的片段：' : recompressPhase === 'merge' ? '待合并的分段概要：' : '待重压的概要：')
    : '原始条目：')
  for (const [index, entry] of input.entries.entries()) {
    lines.push(`${index + 1}. **${entry.title}**${entry.tags.length > 0 ? `（标签：${entry.tags.join(', ')}）` : ''}`)
    lines.push(indentBody(entry.body))
  }
  return lines.join('\n')
}

/**
 * 直调 LLM 总结记忆条目（summarizeWithLlm 模式）。
 * @param ctx - 插件上下文（提供 ctx.llm 服务）
 * @param config - 直调配置（provider/model 可留空走会话路由）
 * @param input - 压缩入参
 * @param agent - 可选：提供当前会话路由（requestHeader）作 provider/model 回退，并**提供会话 id**
 * @param signal - 可选取消信号，转发给适配器
 * @param fallbackTarget - 周期任务等无 agent 上下文时的路由回退
 * @param sessionId - 可选会话 id（无 agent 时由调用方从活跃会话取；见下）
 * @returns 概要正文 + 实际路由 + usage
 *
 * ⚠ **sessionId 不是装饰**（2026-09-15 事故实证）：网关类 provider（opencode.ai / OpenCode Go）
 * 要求请求头 `x-opencode-session`，而该头由宿主插件 `dsh-x-opencode-session` 依据
 * `GenerateOptions.sessionId` 注入（它用 AsyncLocalStorage 把该值带进 fetch）。
 * 本函数此前**从不传 sessionId** ⇒ 头缺失 ⇒ provider 直接拒绝：
 * `Request is missing x-opencode-session and cannot be routed efficiently`
 * ⇒ **时间压缩 100% 失败**（日/周概要停摆）。故：有 agent 用 `agent.session.id`，
 * 无 agent（周期补压）由调用方显式传入活跃会话 id；两者皆无时**不传**（保持零回归）。
 */
export async function summarizeEntries(
  ctx: Context,
  config: SummarizerConfig,
  input: SummarizeInput,
  agent?: Agent,
  signal?: AbortSignal,
  fallbackTarget?: { provider: string; model: string },
  sessionId?: Agent['session']['id'],
): Promise<MemorySummaryResult> {
  const target = resolveTarget(config, agent, fallbackTarget)
  const prompt = buildSummaryPrompt(input, config.summaryMaxChars ?? DEFAULT_SUMMARY_MAX_CHARS)
  const effectiveSessionId = sessionId ?? agent?.session?.id

  const messages: Message[] = [
    createUserMessage({
      content: [{ type: 'text', text: prompt }],
      source: { kind: 'dsh-agent-memory' },
    }),
  ]
  // 输出 token 上限同时容纳米额正文与模型的内部推理。真实概要复放（2026-12-23）
  // 在分段步骤两次触顶：一次已有 984 字正文，一次正文 0 字而 outputTokens=16000。
  // 这只说明「本次预算被推理耗尽」，不等于内容不合格。故对 MAX_TOKENS **至多放手一次**
  // （预算翻倍，封顶 100000）；其余 finish 原因仍原样抛，第二次仍触顶也照常失败关闭。
  // 不接受被截断的半成品：恢复尝试必须重新完整收尾。上限只影响能否说完，绝不影响末尾的字数硬闸。
  const baseMaxTokens = config.maxTokens ?? DEFAULT_MAX_TOKENS
  let attemptMaxTokens = baseMaxTokens
  for (let attempt = 1; ; attempt += 1) {
    const assembler = new BlockAssembler()
    // 生成选项与原先逐字段一致；跨包解析在重试循环里把 purpose 泛化为 never，故显式回到
    // 原声明类型 GenerateOptions（不改变运行时字段）。
    const options = {
      provider: target.provider,
      model: target.model,
      messages,
      maxTokens: attemptMaxTokens,
      purpose: 'compaction',
      ...(signal === undefined ? {} : { signal }),
      // 零回归：会话 id 缺失时**不加该键**（options 形状与 v0.8.0 逐字段一致）
      ...(effectiveSessionId === undefined || effectiveSessionId === ''
        ? {}
        : { sessionId: effectiveSessionId }),
    } as unknown as GenerateOptions
    for await (const chunk of ctx.llm.stream(options)) assembler.push(chunk)

    const error = finishError(assembler.finish, () =>
      `已产出 ${partialChars(assembler.blocks())} 字符；usage=${JSON.stringify(assembler.usage ?? null)}`)
    if (error !== undefined) {
      const code = (error as Error & { code?: string }).code
      const nextMaxTokens = Math.min(attemptMaxTokens * 2, MAX_SUMMARY_TOKEN_RETRY_CAP)
      if (code === 'MAX_TOKENS' && attempt === 1 && nextMaxTokens > attemptMaxTokens) {
        attemptMaxTokens = nextMaxTokens
        continue
      }
      throw error
    }

    const rawOutput = assembler.blocks()
    const summary = summaryText(rawOutput)
    if (summary.length === 0) {
      throw new Error('记忆压缩：模型未产出任何文本概要')
    }
    return {
      body: summary.map((block) => block.text).join('\n'),
      provider: options.provider,
      model: options.model,
      maxTokens: attemptMaxTokens,
      ...(assembler.usage === undefined ? {} : { usage: assembler.usage }),
    }
  }
}

// ---------- 内部辅助 ----------

/** 路由解析：显式配置 → 会话路由 → fallbackTarget（周期任务等无 agent 上下文用）→ fail loud */
function resolveTarget(
  config: SummarizerConfig,
  agent?: Agent,
  fallbackTarget?: { provider: string; model: string },
): { provider: string; model: string } {
  if (config.provider.length > 0 && config.model.length > 0) {
    return { provider: config.provider, model: config.model }
  }
  const header = agent?.session.requestHeader()?.config
  if (header !== undefined && header.provider.length > 0 && header.model.length > 0) {
    return { provider: header.provider, model: header.model }
  }
  if (fallbackTarget !== undefined && fallbackTarget.provider.length > 0 && fallbackTarget.model.length > 0) {
    return { provider: fallbackTarget.provider, model: fallbackTarget.model }
  }
  throw new Error(
    '记忆压缩：缺少 provider/model —— 请设置 summarizer.provider/model、在有会话请求路由（requestHeader）的上下文中触发，或提供 fallbackTarget',
  )
}

/** 正文缩进：条目正文多行时统一缩进（续行与首行对齐），保持清单可读 */
function indentBody(body: string): string {
  const parts = body.split(/\r?\n/)
  const first = parts[0] ?? ''
  const rest = parts.slice(1)
  return '   ' + [first, ...rest.map((line) => '   ' + line)].join('\n')
}

/** 终结 finish → 失败映射（fail closed：error/aborted/max-tokens 全部抛错）
 *  @param evidence - 可选：失败时的**可归因证据**（惰性求值，只在错误分支调用）。
 *  2026-09-15 加：截断此前只报「上限处截断」，无法区分「模型在写长文」与「reasoning 烧完预算」 */
function finishError(finish: FinishReason, evidence?: () => string): Error | undefined {
  switch (finish.kind) {
    case 'error':
    case 'aborted': {
      const error = new Error(finish.failure.message) as Error & { code?: string }
      error.code = finish.failure.code
      return error
    }
    case 'max-tokens': {
      const detail = evidence === undefined ? '' : `；${evidence()}`
      const error = new Error(
        `记忆压缩：输出在 token 上限处截断（概要不完整${detail}）`,
      ) as Error & { code?: string }
      error.code = 'MAX_TOKENS'
      return error
    }
    default:
      return undefined
  }
}

/** 部分产出字符数（纯函数）：只数文本块——截断归因用（reasoning 块不计入） */
function partialChars(blocks: readonly ContentBlock[]): number {
  let total = 0
  for (const block of blocks) {
    if (block.type === 'text') total += block.text.length
  }
  return total
}

/** 拒绝图像输出，只保留文本块 */
function summaryText(blocks: readonly ContentBlock[]): Array<Extract<ContentBlock, { type: 'text' }>> {
  if (contentHasImage(blocks)) {
    throw new LlmError('记忆压缩概要不能包含图像输出', 'UNSUPPORTED_CONTENT')
  }
  return blocks.filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
}
