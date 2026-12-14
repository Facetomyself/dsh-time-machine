import { history, membership, Problem, restriction } from './history.js'
import { editableText } from './library.js'

// Anchor to the durable RPC / final reply id. Never use a visible row index,
// matching prose or approximate times: rows can be recycled by the virtual list.
export async function preview(s, id, side, key, signal) {
  const { group, row, issue } = membership(s, id)
  if (issue) throw new Problem(issue)
  if (!['user', 'assistant'].includes(side) || typeof key !== 'string' || !key)
    throw new Problem('boundary')
  const log = await history(s.api, id, signal)
  const before = side === 'user'
  const matches = log.turns.filter((p) => (before ? p.rpc : p.reply) === key)
  const anchor = matches[0]
  if (matches.length !== 1 || anchor.inputs !== 1 || anchor.foreign) throw new Problem('boundary')
  const index = log.turns.indexOf(anchor)
  const point = before ? log.turns[index - 1] : anchor
  const problem = restriction(log, anchor) || (point && restriction(log, point))
  if (problem) throw new Problem(problem)
  if (!point && log.goalSeq >= 0) throw new Problem('goal')
  const source = { id, owner: group.workspaceId, cwd: row.cwd, point, log }
  const plan = {
    source,
    anchor,
    before,
    later: log.turns.length - index - (before ? 0 : 1),
    label: group.title || group.path,
  }
  if (before) {
    try {
      plan.draft = await editableText(s.api, id, anchor, signal)
    } catch {
      signal.throwIfAborted()
      throw new Problem('textOnly')
    }
  }
  signal.throwIfAborted()
  return plan
}

// Called only after opening a verified destination. Do not replace existing
// drafts, claim states, chips, attachments or any pending input. No submit path.
export function fillDraft(input, text) {
  const state = input?.state.getSnapshot()
  if (
    !text ||
    !state ||
    state.phase !== 'plain' ||
    state.draft !== '' ||
    state.attachmentIds?.length !== 0 ||
    state.occurrences?.length !== 0 ||
    state.queue?.length !== 0
  )
    return false
  input.setDraft(text)
  if (input.state.getSnapshot().draft !== text) return false
  input.focus?.()
  return true
}

export function userKey(owner) {
  const source = owner?.source
  return owner?.kind === 'user' &&
    source?.kind === 'user' &&
    !source.principal &&
    typeof source.rpcId === 'string' &&
    source.rpcId
    ? source.rpcId
    : null
}
