import { history, membership, Problem, restriction, emptyRestriction } from './history.js'

const inFlight = new Set()
async function locked(key, operation) {
  if (inFlight.has(key)) throw new Problem('busy')
  inFlight.add(key)
  try {
    return await operation()
  } finally {
    inFlight.delete(key)
  }
}

function grouped(s, id, owner) {
  const m = membership(s, id)
  if (m.issue) throw new Problem(m.issue)
  if (m.group.workspaceId !== owner) throw new Problem('changed')
  return m
}

async function idle(s, id, cursor, signal) {
  const result = await s.api.state({ sessionId: id }, signal)
  if (!result?.ok) throw new Problem('read')
  const state = result.value
  if (state.cursor !== cursor) throw new Problem('changed')
  if (
    state.running !== false ||
    state.pendingInput?.length !== 0 ||
    !(state.queue?.length === 0 || (state.active === false && state.queue === null))
  )
    throw new Problem('busy')
}

async function preflight(s, source, signal) {
  const { log, point } = source
  const issue = restriction(log, point)
  if (issue) throw new Problem(issue)
  await currentSource(s, source, signal)
}

async function currentSource(s, { id, owner, cwd, log }, signal) {
  const check = () => {
    if (grouped(s, id, owner).row.cwd !== cwd) throw new Problem('changed')
  }
  check()
  await idle(s, id, log.cursor, signal)
  signal.throwIfAborted()
  check()
}

// Compare matching, bounded Remote pages without storing message contents.
// Cuts, not live cursors, keep a later append out of the comparison.
async function samePrefix(api, source, child, end, signal) {
  let beforeSeq = end + 1
  for (let page = 0; page < 128; page++) {
    signal.throwIfAborted()
    const pair = await Promise.all(
      [source, child].map((sessionId) =>
        api.page(
          {
            address: { kind: 'session', sessionId },
            throughSeq: end,
            beforeSeq,
            maxMessages: 48,
          },
          signal,
        ),
      ),
    )
    if (!pair.every((r) => r.ok && r.value.cursor === end)) return false
    const [a, b] = pair.map((r) => r.value)
    if (
      !a.records?.length ||
      a.hasMore !== b.hasMore ||
      JSON.stringify(a.records) !== JSON.stringify(b.records)
    )
      return false
    if (!a.records.every((entry, i) => entry.event.seq === beforeSeq - a.records.length + i))
      return false
    beforeSeq -= a.records.length
    if (!a.hasMore) return beforeSeq === 0
  }
  return false
}

// Never blindly retry a mutation: publication can succeed before attachment,
// the client reply or a projection refresh fails. Return a partial receipt.
export async function verify(s, source, child, signal, timeout = 5000) {
  if (!child || child === source.id) throw new Problem('invalid')
  const result = { child, verified: false }
  try {
    await s.sessions.refresh()
    const deadline = Date.now() + timeout
    while (membership(s, child).issue && Date.now() < deadline) {
      signal.throwIfAborted()
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    const m = grouped(s, child, source.owner)
    if (m.row.cwd !== source.cwd) throw new Problem('group')
    const log = await history(s.api, child, signal)
    const last = log.turns.at(-1)
    if (
      log.cut !== source.point.end + 1 ||
      last?.end !== source.point.end ||
      last.reason !== source.point.reason ||
      last.turn !== source.point.turn ||
      restriction(log, last) !== null ||
      log.open ||
      log.pending ||
      log.jobs ||
      log.tasks ||
      log.approvals ||
      log.goalSeq > last.end ||
      log.phase !== source.point.phase
    )
      throw new Problem('invalid')
    if (!(await samePrefix(s.api, source.id, child, last.end, signal))) throw new Problem('invalid')
    await idle(s, child, log.cursor, signal)
    grouped(s, child, source.owner)
    return { ...result, verified: true, childCursor: log.cursor }
  } catch {
    return result
  }
}

export function branch(s, source, signal) {
  return locked(source.id, async () => {
    await preflight(s, source, signal)
    let child
    try {
      child = await s.sessions.fork({
        sessionId: source.id,
        atSeq: source.point.end,
        allowMigration: false,
        increaseTitle: false,
      })
    } catch (e) {
      const details = e.rpcError?.details
      if (
        e.rpcError?.code === 'session/workspace-attach-failed' &&
        typeof details?.sessionId === 'string'
      ) {
        return { child: details.sessionId, verified: false }
      }
      throw new Problem('uncertain')
    }
    return verify(s, source, child, signal)
  })
}

// The first prompt has no previous completed turn. Ask the host for a new
// empty session, never for a negative fork boundary or an existing blank id.
export function startEmpty(s, plan, signal) {
  const { source, anchor } = plan
  return locked(source.id, async () => {
    if (
      !plan.before ||
      source.point !== undefined ||
      typeof plan.draft !== 'string' ||
      (!plan.draft.trim() && !plan.files?.length)
    )
      throw new Problem('boundary')
    const issue = emptyRestriction(source.log, anchor)
    if (issue) throw new Problem(issue)
    await currentSource(s, source, signal)
    const known = new Set(s.sessions.list.getSnapshot().ids)
    let child
    try {
      child = await s.sessions.create({ workspaceId: source.owner })
    } catch {
      throw new Problem('uncertain')
    }
    if (!child || known.has(child)) throw new Problem('uncertain')
    const result = { child, verified: false }
    try {
      await s.sessions.refresh()
      const blank = () => {
        const { row, group, issue, archived } = membership(s, child)
        return (
          issue === 'unsupported' &&
          row?.blank === true &&
          !row.origin &&
          (!row.formatStatus || row.formatStatus === 'current') &&
          row.running === false &&
          !archived &&
          group?.workspaceId === source.owner &&
          row.cwd === source.cwd &&
          group.path === source.cwd
        )
      }
      const deadline = Date.now() + 4000
      while (!blank() && Date.now() < deadline) {
        signal.throwIfAborted()
        await new Promise((r) => setTimeout(r, 80))
      }
      if (!blank()) return result
      const log = await history(s.api, child, signal)
      if (
        log.open ||
        log.cut ||
        log.turns.length ||
        log.pending ||
        log.goalSeq >= 0 ||
        log.jobs ||
        log.tasks ||
        log.approvals
      )
        return result
      await idle(s, child, log.cursor, signal)
      return { ...result, verified: blank() }
    } catch {
      return result
    }
  })
}

export function archiveSource(s, source, receipt, signal) {
  return locked(source.id, async () => {
    if (!receipt.verified || receipt.child === source.id || !receipt.child)
      throw new Problem('invalid')
    await preflight(s, source, signal)
    const latest = await verify(s, source, receipt.child, signal, 0)
    if (!latest.verified || latest.childCursor !== receipt.childCursor) throw new Problem('changed')
    await preflight(s, source, signal)
    await s.workspaces.archiveSession(source.id, { stopActivity: false })
    if (!membership(s, source.id).archived) throw new Problem('archive')
  })
}

// The management panel has no verified replacement session. Check its own
// target afresh instead of inferring readiness from a stale list snapshot.
export function changeArchive(s, item, signal) {
  return locked(item.id, async () => {
    const inspect = () => {
      const m = membership(s, item.id)
      if (
        m.archived !== item.archived ||
        !m.row ||
        m.row.running !== false ||
        m.row.cwd !== item.cwd ||
        m.group?.workspaceId !== item.owner ||
        (item.archived ? m.issue !== 'archived' : m.issue !== null)
      )
        throw new Problem('changed')
    }
    inspect()
    if (item.archived) {
      signal.throwIfAborted()
      await s.workspaces.unarchiveSession(item.id)
    } else {
      const log = await history(s.api, item.id, signal)
      if (log.cursor !== item.cursor) throw new Problem('changed')
      if (
        log.open ||
        log.pending ||
        log.approvals ||
        log.tasks ||
        log.jobs ||
        !['none', 'paused', 'complete'].includes(log.phase)
      )
        throw new Problem('busy')
      await idle(s, item.id, log.cursor, signal)
      signal.throwIfAborted()
      inspect()
      await s.workspaces.archiveSession(item.id, { stopActivity: false })
    }
    if (membership(s, item.id).archived === item.archived) throw new Problem('archive')
  })
}
