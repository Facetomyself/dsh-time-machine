import test from 'node:test'
import assert from 'node:assert/strict'
import { history, timeline, membership, restriction } from '../src/history.js'
import { branch, verify, archiveSource } from '../src/actions.js'
import { fake } from './fixture.mjs'

function sample() {
  const f = fake(),
    log = timeline(f.journal.a)
  return {
    ...f,
    source: { id: 'a', log, point: log.turns[0], owner: 'demo', cwd: '/demo' },
    signal: new AbortController().signal,
  }
}
test('backwards pagination, short previews only', async () => {
  const { s, source, signal } = sample()
  const log = await history(s.api, 'a', signal)
  assert.deepEqual(log, source.log)
  assert.equal(log.turns[0].end, 4)
  assert.equal(log.tools - log.turns[0].toolsThrough, 2)
  assert(!JSON.stringify(log).includes('hidden'))
})
test('duplicate or missing sequences reject', () => {
  const { journal } = sample()
  assert.throws(() => timeline(journal.a.slice(1)), /invalid/)
  assert.throws(() => timeline([...journal.a, ...journal.a]), /invalid/)
})
test('a changing cursor cannot silently cross pages', async () => {
  const { s, signal } = sample()
  const read = s.api.page
  s.api.page = async (r) => {
    const v = await read(r)
    if (r.beforeSeq) v.value.cursor++
    return v
  }
  await assert.rejects(history(s.api, 'a', signal), /invalid/)
})
test('read failures do not leak remote error text', async () => {
  const { s, signal } = sample()
  s.api.page = async () => ({ ok: false, error: { message: 'hidden' } })
  await assert.rejects(history(s.api, 'a', signal), { message: 'read' })
})
test('closed goal and failed human turns are eligible when idle', () => {
  const { journal } = sample()
  journal.a[1].data.source.kind = 'goal'
  journal.a[9].data.reason.kind = 'error'
  const log = timeline(journal.a)
  assert.deepEqual(
    log.turns.map((t) => restriction(log, t)),
    [null, null, null],
  )
})
test('queued items at an old cut survive even when drained today', () => {
  const { journal } = sample()
  journal.a[2] = {
    seq: 2,
    type: 'agent/inbox/spliced',
    data: { target: 'next-turn', start: 0, inserted: [{ id: 'm' }] },
  }
  journal.a[7] = {
    seq: 7,
    type: 'agent/inbox/spliced',
    data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] },
  }
  const log = timeline(journal.a)
  assert.equal(restriction(log, log.turns[0]), 'pending')
  assert.equal(restriction(log, log.turns[1]), null)
})
for (const [type, data, want] of [
  ['job/registered', { jobId: 'one' }, 'busy'],
  ['team/task', { task: { id: 't', status: 'in_progress' } }, 'busy'],
  ['approval/asked', { id: 'a' }, 'busy'],
  ['turn/start', { turn: 4 }, 'busy'],
  ['goal/change', { goal: { phase: 'blocked' } }, 'goalBlocked'],
  ['goal/change', { goal: { phase: 'paused' } }, 'goalPaused'],
])
  test(`protect ${type} ${data.goal?.phase ?? ''}`, () => {
    const f = sample()
    f.add(type, data)
    const log = timeline(f.journal.a)
    assert.equal(restriction(log, log.turns[0]), want)
  })
test('membership is checked against actual slots, not only cwd', () => {
  const { s, group, groups, list } = sample()
  group.sessionIds = []
  assert.equal(membership(s, 'a').issue, 'group')
  group.sessionIds = ['a']
  groups.archivedSessionIds = ['a']
  assert.equal(membership(s, 'a').issue, 'archived')
  groups.archivedSessionIds = []
  list.byId.a.origin = 'subagent'
  assert.equal(membership(s, 'a').issue, 'unsupported')
})
test('preflight detects new activity before mutation', async () => {
  const { s, source, signal, calls, add } = sample()
  add('session/title')
  await assert.rejects(branch(s, source, signal), /changed/)
  assert.equal(calls.length, 0)
})
test('pending approvals and queue block the request', async () => {
  const { s, source, signal, calls } = sample()
  const state = s.api.state
  for (const patch of [{ queue: [{}] }, { pendingInput: ['approval'] }, { running: true }]) {
    s.api.state = async (r) => ({ ok: true, value: { ...(await state(r)).value, ...patch } })
    await assert.rejects(branch(s, source, signal), /busy/)
  }
  assert.equal(calls.length, 0)
})
test('fork through inclusive end, no send or automatic archive', async () => {
  const { s, source, signal, calls } = sample()
  const receipt = await branch(s, source, signal)
  assert.equal(receipt.verified, true)
  assert.deepEqual(calls, [
    ['fork', { sessionId: 'a', atSeq: 4, allowMigration: false, increaseTitle: false }],
  ])
  await archiveSource(s, source, receipt, signal)
  assert.deepEqual(calls[1], ['archive', 'a', { stopActivity: false }])
})
test('source changes after fork prevent archive', async () => {
  const { s, source, signal, calls, add } = sample()
  const r = await branch(s, source, signal)
  add('session/title')
  await assert.rejects(archiveSource(s, source, r, signal), /changed/)
  assert.equal(calls.length, 1)
})
test('missing group or invalid child cut cannot authorize archive', async () => {
  const { s, source, signal, group, journal } = sample()
  await branch(s, source, signal)
  group.sessionIds = ['a']
  const r = await verify(s, source, 'b', signal, 0)
  assert.equal(r.verified, false)
  await assert.rejects(archiveSource(s, source, r, signal), /invalid/)
  group.sessionIds.push('b')
  journal.b.at(-1).data.inherited = false
  assert.equal((await verify(s, source, 'b', signal, 0)).verified, false)
})
test('attachment failure retains published id, never retries', async () => {
  const { s, source, signal } = sample()
  let tries = 0
  s.sessions.fork = async () => {
    tries++
    throw { rpcError: { code: 'session/workspace-attach-failed', details: { sessionId: 'b' } } }
  }
  assert.deepEqual(await branch(s, source, signal), { child: 'b', verified: false })
  assert.equal(tries, 1)
})
test('unknown outcome and overlapping requests do not retry', async () => {
  const { s, source, signal } = sample()
  s.sessions.fork = async () => {
    throw Error('offline')
  }
  const a = branch(s, source, signal)
  const b = branch(s, source, signal)
  await Promise.all([assert.rejects(a, /uncertain/), assert.rejects(b, /busy/)])
})

test('foreign jobs and teams belong to their own session', () => {
  const f = sample()
  f.add('job/registered', { jobId: 'j', owner: 'parent' })
  f.add('team/task', { teamId: 'parent', task: { id: 't', status: 'in_progress' } })
  const child = timeline(f.journal.a, 'child'),
    parent = timeline(f.journal.a, 'parent')
  assert.equal(child.tasks + child.jobs, 0)
  assert.equal(parent.tasks + parent.jobs, 2)
})
test('reject duplicate queue identities across placements', () => {
  const f = sample()
  for (const target of ['next-turn', 'next-step'])
    f.add('agent/inbox/spliced', { target, start: 0, inserted: [{ id: 'm' }] })
  assert.throws(() => timeline(f.journal.a), /invalid/)
})
test('same cut with a different prefix fails verification', async () => {
  const { s, source, signal, journal } = sample()
  await branch(s, source, signal)
  journal.b[2] = { ...journal.b[2], data: { arguments: 'other' } }
  assert.equal((await verify(s, source, 'b', signal, 0)).verified, false)
})
test('new job on child prevents archive', async () => {
  const { s, source, signal, journal, calls } = sample()
  const receipt = await branch(s, source, signal)
  journal.b.push({ type: 'job/registered', seq: 6, data: { owner: 'b', jobId: 'job' } })
  await assert.rejects(archiveSource(s, source, receipt, signal), /changed/)
  assert.equal(calls.length, 1)
})

for (const past of ['none', 'complete', 'paused', 'active', 'blocked', 'unknown']) {
  test(`historical goal ${past} with subsequent changes`, () => {
    for (const now of ['none', 'complete', 'paused', 'active', 'blocked', 'unknown']) {
      const f = sample()
      f.journal.a[2] = { type: 'goal/change', seq: 2, data: { goal: { phase: past } } }
      f.add('goal/change', { goal: { phase: now } })
      const log = timeline(f.journal.a)
      const allowed = ['none', 'complete'].includes(past) && ['none', 'complete'].includes(now)
      assert.equal(restriction(log, log.turns[0]) === null, allowed, `${past} -> ${now}`)
    }
  })
}
test('a changed goal after preview prevents a stale fork, even when settled', async () => {
  const { s, source, signal, add, calls } = sample()
  add('goal/change', { operation: 'clear' })
  await assert.rejects(branch(s, source, signal), /changed/)
  assert.equal(calls.length, 0)
})
