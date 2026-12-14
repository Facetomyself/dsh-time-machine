import assert from 'node:assert/strict'
import test from 'node:test'
import { fake } from './fixture.mjs'
import { preview } from '../src/rewind.js'
import { startEmpty } from '../src/actions.js'

function example({ queue = true, goal = true, file = true } = {}) {
  const f = fake(),
    log = f.journal.a
  log[1].data.source.rpcId = 'first'
  if (file)
    log[1].data.content.unshift({
      type: 'file',
      attachment: { name: 'sample.md', attachmentId: 'sha256:' + 'a'.repeat(64), bytes: 5 },
    })
  if (queue) {
    log[2] = {
      seq: 2,
      type: 'agent/inbox/spliced',
      data: { target: 'next-step', start: 0, inserted: [{ id: 'later' }] },
    }
    log[7] = {
      seq: 7,
      type: 'agent/inbox/spliced',
      data: { target: 'next-step', start: 0, inserted: [], removedCount: 1 },
    }
  }
  log[4].data.reason.kind = 'error'
  if (goal) {
    log[3] = { seq: 3, type: 'goal/change', data: { goal: { phase: 'active' } } }
    f.add('goal/change', { operation: 'clear' })
  }
  const signal = AbortSignal.timeout(5000)
  f.s.sessions.create = async (opts) => {
    f.calls.push(['create', opts])
    f.list.ids.push('fresh')
    f.list.byId.fresh = { ...f.list.byId.a, id: 'fresh', blank: true }
    f.group.sessionIds.push('fresh')
    f.journal.fresh = []
    return 'fresh'
  }
  return { ...f, signal, first: () => preview(f.s, 'a', 'user', 'first', signal) }
}
for (const [label, options] of [
  ['combined', {}],
  ['historical queue', { goal: false, file: false }],
  ['cleared goal', { queue: false, file: false }],
  ['attachment', { queue: false, goal: false }],
]) {
  test(`before the first prompt: ${label}`, async () => {
    const { first, s, signal, calls, journal } = example(options)
    const original = structuredClone(journal.a)
    const plan = await first()
    assert.equal(plan.source.point, undefined)
    assert.equal(plan.draft, original[1].data.content.at(-1).text)
    assert.equal(plan.files.length, options.file === false ? 0 : 1)
    assert.deepEqual(calls, [])
    const result = await startEmpty(s, plan, signal)
    assert.deepEqual(result, { child: 'fresh', verified: true })
    assert.deepEqual(calls, [['create', { workspaceId: 'demo' }]])
    assert.deepEqual(journal.fresh, [])
    assert.deepEqual(journal.a, original)
  })
}
test('keeping the first round still rejects its pending queue', async () => {
  const { s, signal } = example()
  await assert.rejects(preview(s, 'a', 'tail', '1:4', signal), /pending/)
})
test('first prompt still checks live state at preview and confirmation', async () => {
  for (const phase of ['active', 'blocked']) {
    const f = example()
    f.add('goal/change', { goal: { phase } })
    await assert.rejects(f.first(), /goal/)
  }
  const f = example()
  const plan = await f.first()
  const state = f.s.api.state
  for (const patch of [
    { queue: [{}] },
    { pendingInput: [{}] },
    { running: true },
    { cursor: 999 },
  ]) {
    f.s.api.state = async (req) => ({ ok: true, value: { ...(await state(req)).value, ...patch } })
    await assert.rejects(startEmpty(f.s, plan, f.signal), /busy|changed/)
  }
  assert.equal(f.calls.length, 0)
})
test('unsupported input is never silently dropped', async () => {
  for (const content of [
    [{ type: 'file' }],
    [{ type: 'audio' }, { type: 'text', text: 'sample' }],
    [{ type: 'text', text: ' ' }],
  ]) {
    const f = example()
    f.journal.a[1].data.content = content
    await assert.rejects(f.first(), /textOnly|attachmentInvalid/)
    assert.deepEqual(f.calls, [])
  }
})

test('the draft can be farther back than one history page', async () => {
  const f = example()
  const raw = f.journal.a
  raw.splice(
    2,
    0,
    ...Array.from({ length: 110 }, (_, i) => ({
      type: 'assistant/message',
      data: { message: { id: `reply-${i}` } },
    })),
  )
  raw.forEach((e, i) => (e.seq = i))
  const plan = await f.first()
  assert.equal(plan.files.length, 1)
  assert.equal(plan.draft, raw[1].data.content[1].text)
  assert.equal(plan.anchor.pending, 1)
  assert.equal(plan.source.log.pending, 0)
  assert.equal((await startEmpty(f.s, plan, f.signal)).verified, true)
})
test('first user action cannot stand in for a real prefix cut or change workspace', async () => {
  const f = example()
  const plan = await f.first()
  await assert.rejects(startEmpty(f.s, { ...plan, before: false }, f.signal), /boundary/)
  await assert.rejects(
    startEmpty(f.s, { ...plan, source: { ...plan.source, point: plan.anchor } }, f.signal),
    /boundary/,
  )
  f.list.byId.a.cwd = f.group.path = '/changed'
  await assert.rejects(startEmpty(f.s, plan, f.signal), /changed/)
  assert.equal(f.calls.length, 0)
})
