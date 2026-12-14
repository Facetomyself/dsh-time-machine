import { history, membership, Problem, restriction, canEdit, emptyRestriction } from './history.js'
import { readDraft } from './library.js'

// Anchor to the durable RPC / final reply id. Never use a visible row index,
// matching prose or approximate times: rows can be recycled by the virtual list.
export async function preview(s, id, side, key, signal) {
  const { group, row, issue } = membership(s, id)
  if (issue) throw new Problem(issue)
  if (!['user', 'assistant', 'tail'].includes(side) || typeof key !== 'string' || !key)
    throw new Problem('boundary')
  const log = await history(s.api, id, signal)
  const before = side === 'user'
  if (log.open) throw new Problem('busy')
  const matches = log.turns.filter(
    (p) => (before ? p.rpc : side === 'tail' ? `${p.turn}:${p.end}` : p.reply) === key,
  )
  const anchor = matches[0]
  if (matches.length !== 1) throw new Problem('boundary')
  if (anchor.foreign) throw new Problem('foreign')
  if (before && anchor.inputs !== 1) throw new Problem('textOnly')
  const index = log.turns.indexOf(anchor)
  const point = before ? log.turns[index - 1] : anchor
  // A draft comes from the clicked turn, but the inherited prefix ends
  // immediately before it. Do not demand a successful response to the draft.
  if (before && !canEdit(anchor))
    throw new Problem(anchor.reason === 'blocked' ? 'blocked' : 'ending')
  const problem = point ? restriction(log, point) : emptyRestriction(log, anchor)
  if (problem) throw new Problem(problem)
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
      const { text, files } = await readDraft(s.api, id, anchor, signal)
      plan.draft = text
      plan.files = files
    } catch (e) {
      signal.throwIfAborted()
      if (e instanceof Problem) throw e
      throw new Problem('textOnly')
    }
  }
  signal.throwIfAborted()
  return plan
}

// Called only after opening a verified destination. Do not replace existing
// drafts, claim states, chips, attachments or any pending input. No submit path.
export function fillDraft(input, text, files = [], conversation, id) {
  const state = input?.state.getSnapshot()
  if (
    (!text && !files.length) ||
    !state ||
    state.phase !== 'plain' ||
    state.draft !== '' ||
    state.attachmentIds?.length !== 0 ||
    state.occurrences?.length !== 0 ||
    state.queue?.length !== 0
  )
    return false
  const created = []
  let attached = false
  try {
    for (const file of files) {
      const drafts = conversation.createDrafts(id, [file], true)
      created.push(...drafts)
      if (drafts.length !== 1) throw Error()
    }
    const ids = created.map((item) => item.id)
    if (ids.length) {
      if (!input.addAttachments(ids)) throw Error()
      attached = true
    }
    if (text) input.setDraft(text)
    const next = input.state.getSnapshot()
    if (
      next.draft !== text ||
      next.attachmentIds.length !== ids.length ||
      !ids.every((v, i) => v === next.attachmentIds[i])
    )
      throw Error()
  } catch {
    if (attached) for (const item of created) input.removeAttachment(item.id)
    if (created.length) conversation.releaseDraftAttachments(created)
    if (text && input.state.getSnapshot().draft === text) input.setDraft('')
    return false
  }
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
