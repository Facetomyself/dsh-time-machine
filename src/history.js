// Work exclusively with the user-visible DSH Remote contract. Discard streams,
// tool payloads, system text and assistant internals before retaining any data.
export class Problem extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}
const requireThat = (value, code = 'invalid') => {
  if (!value) throw new Problem(code)
}
const integer = (n) => Number.isSafeInteger(n) && n >= 0

function summarize(e) {
  const d = e.data ?? {}
  const item = { type: e.type, seq: e.seq, time: e.time }
  switch (e.type) {
    case 'session/end-seed':
      return { ...item, inherited: d.inherited === true }
    case 'turn/start':
    case 'turn/end':
      return { ...item, turn: d.turn, reason: d.reason?.kind }
    case 'user/message': {
      const human = d.source?.kind === 'user'
      const text =
        human && Array.isArray(d.content)
          ? d.content
              .filter((b) => b.type === 'text')
              .map((b) => b.text)
              .join(' ')
              .trim()
              .slice(0, 240)
          : ''
      return {
        ...item,
        human,
        automatic: d.source?.kind === 'goal',
        text,
        rpc: human && !d.source.principal ? d.source.rpcId : undefined,
        foreign: !!d.source?.principal,
      }
    }
    case 'assistant/message':
      return { ...item, messageId: d.message?.id }
    case 'goal/change':
      return { ...item, phase: d.operation === 'clear' ? 'none' : (d.goal?.phase ?? 'unknown') }
    case 'agent/inbox/spliced':
      return {
        ...item,
        target: d.target,
        start: d.start,
        removed: d.removedCount ?? 0,
        ids: d.inserted?.map((m) => m.id),
      }
    case 'job/registered':
    case 'job/settled':
      return { ...item, id: d.jobId, owner: d.owner }
    case 'team/member':
      return { ...item, owner: d.teamId, id: d.member?.id }
    case 'team/task':
      return { ...item, owner: d.teamId, id: d.task?.id, status: d.task?.status }
    case 'approval/asked':
    case 'approval/decided':
      return { ...item, id: d.id }
    default:
      return item
  }
}

export const timeline = (events, id) => fold(events.map(summarize), id)

function fold(events, id) {
  const jobs = new Set(),
    tasks = new Set(),
    members = new Set(),
    approvals = new Set()
  const inbox = new Map([
    ['next-turn', []],
    ['next-step', []],
  ])
  const turns = []
  let cut = 0,
    phase = 'none',
    goalSeq = -1,
    current,
    tools = 0
  const pending = () => inbox.get('next-turn').length + inbox.get('next-step').length
  for (let i = 0; i < events.length; i++) {
    const e = events[i]
    requireThat(e?.seq === i && typeof e.type === 'string')
    if (id && e.owner && e.owner !== id) continue
    switch (e.type) {
      case 'session/end-seed':
        if (e.inherited) cut = i
        break
      case 'turn/start':
        requireThat(!current && integer(e.turn))
        current = { turn: e.turn, start: i, time: e.time, human: false, text: '', tools: 0 }
        break
      case 'user/message':
        if (current && e.automatic) current.automatic = true
        if (current && e.foreign) current.foreign = true
        if (current && e.human) {
          current.inputs = (current.inputs ?? 0) + 1
        }
        if (current && e.human && !current.human) {
          current.rpc = e.rpc
          current.human = true
          current.text = e.text
        }
        break
      case 'assistant/message':
        if (current) current.reply = e.messageId
        break
      case 'tool/call':
        if (current) current.tools++
        tools++
        break
      case 'goal/change':
        phase = e.phase
        goalSeq = i
        break
      case 'job/registered':
        requireThat(e.id)
        jobs.add(e.id)
        break
      case 'job/settled':
        jobs.delete(e.id)
        break
      case 'team/member':
        if (e.id) members.add(e.id)
        break
      case 'team/task':
        requireThat(e.id)
        if (['completed', 'deleted'].includes(e.status)) tasks.delete(e.id)
        else tasks.add(e.id)
        break
      case 'approval/asked':
        approvals.add(e.id)
        break
      case 'approval/decided':
        approvals.delete(e.id)
        break
      case 'agent/inbox/spliced': {
        const queue = inbox.get(e.target),
          size = queue?.length
        requireThat(
          integer(size) &&
            integer(e.start) &&
            integer(e.removed) &&
            Array.isArray(e.ids) &&
            e.ids.every((x) => typeof x === 'string' && x.length > 0) &&
            e.start + e.removed <= size,
        )
        queue.splice(e.start, e.removed, ...e.ids)
        requireThat(new Set([...inbox.values()].flat()).size === pending())
        break
      }
      case 'turn/end':
        requireThat(current && current.turn === e.turn)
        turns.push({
          ...current,
          end: i,
          reason: e.reason,
          phase,
          pending: pending(),
          jobs: jobs.size,
          approvals: approvals.size,
          tasks: tasks.size,
          members: members.size,
          toolsThrough: tools,
        })
        current = undefined
    }
  }
  return {
    turns,
    cut,
    cursor: events.length - 1,
    open: !!current,
    jobs: jobs.size,
    tasks: tasks.size,
    members: members.size,
    approvals: approvals.size,
    pending: pending(),
    goalSeq,
    phase,
    tools,
  }
}

// Accept at most 128 aligned pages per explicit load. Keep only fields needed
// by the timeline; never retain raw pages or write conversation data to storage.
export async function history(api, sessionId, signal) {
  const pages = []
  let cursor, beforeSeq
  for (let i = 0; i < 128; i++) {
    signal.throwIfAborted()
    const result = await api.page(
      {
        address: { kind: 'session', sessionId },
        maxMessages: 48,
        ...(i ? { throughSeq: cursor, beforeSeq } : {}),
      },
      signal,
    )
    requireThat(result?.ok, 'read')
    const p = result.value
    if (!i) {
      cursor = p.cursor
      beforeSeq = cursor + 1
    }
    requireThat(
      cursor === p.cursor &&
        integer(cursor + 1) &&
        typeof p.hasMore === 'boolean' &&
        Array.isArray(p.records),
    )
    requireThat(cursor < 100000, 'limit')
    const page = p.records.map((r) => {
      requireThat(r?.type === 'event' && integer(r.event?.seq))
      return summarize(r.event)
    })
    requireThat((page.length ? page.at(-1).seq + 1 : 0) === beforeSeq)
    pages.push(page)
    if (!p.hasMore) return fold(pages.reverse().flat(), sessionId)
    requireThat(page.length && page[0].seq > 0 && page[0].seq < beforeSeq)
    beforeSeq = page[0].seq
  }
  throw new Problem('limit')
}

export function membership(services, id) {
  const list = services.sessions.list.getSnapshot(),
    groups = services.workspaces.list.getSnapshot()
  const row = list.byId[id]
  const owners = groups.items.filter((w) => w.sessionIds.includes(id))
  const group = owners.length === 1 ? owners[0] : null
  const archived = groups.archivedSessionIds.includes(id)
  let issue = null
  if (
    groups.phase !== 'ready' ||
    groups.state !== 'idle' ||
    list.phase !== 'ready' ||
    !list.ids.includes(id) ||
    !row
  )
    issue = 'unavailable'
  else if (row.origin || row.blank || (row.formatStatus && row.formatStatus !== 'current'))
    issue = 'unsupported'
  else if (archived) issue = 'archived'
  else if (!group || !group.workspaceId || !row.cwd || group.path !== row.cwd) issue = 'group'
  else if (row.running !== false) issue = 'busy'
  return { group, row, archived, issue }
}

// A durable ending and a successful answer are different facts. Keep the
// original reason (also checked on the new branch); never synthesize a turn end.
const endings = new Map([
  ['completed', '完成'],
  ['aborted', '已停止'],
  ['error', '出错'],
  ['interrupted', '中断'],
])
export const endingLabel = (reason) =>
  endings.get(reason) ??
  (reason === 'blocked' ? '阻塞' : reason === 'forked' ? '分支收尾' : '未知状态')
export const supportedEnd = (reason) => endings.has(reason)
export const canEdit = (point) =>
  !!point?.human && point.inputs === 1 && !point.foreign && supportedEnd(point.reason)

function occupied(log) {
  return log.open || log.jobs || log.tasks || log.approvals || log.pending
}

// A fresh composer has no inherited prefix. The end of the first turn is
// not a substitute for the state before the user's first message.
export function emptyRestriction(log, anchor) {
  if (!anchor || log.turns[0] !== anchor || !canEdit(anchor) || !anchor.rpc) return 'boundary'
  if (occupied(log)) return 'busy'
  if (log.phase !== 'none') return 'goal'
  return null
}

export function restriction(log, point) {
  if (occupied(log)) return 'busy'
  if (!point || !log.turns.includes(point)) return 'boundary'
  if (point.foreign) return 'foreign'
  if (point.reason === 'blocked') return 'blocked'
  if (!supportedEnd(point.reason)) return 'ending'
  if (!point.human && !point.automatic) return 'origin'
  if (point.jobs || point.tasks || point.approvals || point.pending) return 'pending'
  // Later changes stay in the source. Only settled endpoints may differ.
  if (log.phase === 'active') return 'goalActive'
  if (log.phase === 'blocked') return 'goalBlocked'
  if (point.phase === 'active' || point.phase === 'blocked') return 'goalCut'
  if (point.phase === 'paused' || log.phase === 'paused')
    return point.phase === log.phase && log.goalSeq <= point.end ? null : 'goalPaused'
  if (!settled(log.phase) || !settled(point.phase)) return 'goalUnknown'
  return null
}

const settled = (phase) => phase === 'complete' || phase === 'none'
export function goalNotice(log, point) {
  if (!point || log.goalSeq <= point.end || !settled(log.phase) || !settled(point.phase)) return ''
  return `${point.phase === 'complete' ? '分支保留当时已完成的目标' : '分支在此处没有目标'}。之后的目标变更只留在原会话。`
}
