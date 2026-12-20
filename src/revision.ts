/**
 * 条目修订快照（从 tools.ts 抽出，供 update 与自动重压共用）。
 *
 * 保留最近 MAX_REVISIONS 条「改前快照」（旧→新）。原因在这里一次裁到 200 字：
 * 写入侧是唯一裁点，读取侧不再裁。空字符串/纯空白视同未给。
 */

import type { Revision } from './types.ts'

/** 写入侧保留的修订快照条数上限 */
export const MAX_REVISIONS = 3

/** 修订原因长度上限（字符，写入侧唯一裁点） */
export const MAX_REVISION_REASON = 200

/** 修订留痕：把「改前快照」推入 revisions，保留最近 MAX_REVISIONS 条（旧→新） */
export function pushRevision(
  existing: { title: string; body: string; revisions?: Revision[] },
  mode: 'replace' | 'append' | 'patch',
  by?: string,
  reason?: string,
): Revision[] {
  const prev = existing.revisions ?? []
  const trimmed = reason?.trim() ?? ''
  const snapshot: Revision = {
    at: new Date().toISOString(),
    prevTitle: existing.title,
    prevBody: existing.body,
    mode,
    ...(by !== undefined ? { by } : {}),
    ...(trimmed.length > 0 ? { reason: trimmed.slice(0, MAX_REVISION_REASON) } : {}),
  }
  return [...prev, snapshot].slice(-MAX_REVISIONS)
}
