import test from 'node:test'
import assert from 'node:assert/strict'
import { fake } from './fixture.mjs'
import { preview, userKey, fillDraft } from '../src/rewind.js'
import { branch, startEmpty } from '../src/actions.js'
function sample() {
  const f = fake()
  for (let i = 0; i < 3; i++) {
    f.journal.a[5 * i + 1].data.source.rpcId = 'req' + i
    f.journal.a[5 * i + 3].data.message.id = 'msg' + i
  }
  return { ...f, signal: AbortSignal.timeout(5000) }
}
test('user action excludes this round and assistant action includes it', async () => {
  const { s, signal, journal } = sample()
  const p = await preview(s, 'a', 'user', 'req1', signal)
  assert.equal(p.source.point.turn, 1)
  assert.equal(p.later, 2)
  assert.equal(p.draft, journal.a[6].data.content[0].text)
  const a = await preview(s, 'a', 'assistant', 'msg1', signal)
  assert.equal(a.source.point.turn, 2)
  assert.equal(a.later, 1)
  assert(!a.draft)
  assert.equal((await branch(s, p.source, signal)).verified, true)
})
test('no positional or text fallback, duplicate ids and shared prompts fail closed', async () => {
  const { s, signal, journal } = sample()
  journal.a[1].data.source.rpcId = 'req1'
  for (const k of ['req1', 'req0', '', null])
    await assert.rejects(preview(s, 'a', 'user', k, signal), /boundary/)
  journal.a[11].data.source.principal = {}
  await assert.rejects(preview(s, 'a', 'assistant', 'msg2', signal), /boundary/)
  assert.equal(userKey({ source: journal.a[11].data.source, kind: 'user' }), null)
  assert.equal(userKey({ source: journal.a[6].data.source, kind: 'steering' }), null)
})
test('stale, busy, mixed input and blocked goals cannot generate interactive rewinds', async () => {
  const f = sample()
  const { s, signal, journal } = f
  const p = await preview(s, 'a', 'user', 'req1', signal)
  f.add('session/title')
  await assert.rejects(branch(s, p.source, signal), /changed/)
  journal.a[6].data.content.push({ type: 'file' })
  await assert.rejects(preview(s, 'a', 'user', 'req1', signal), /textOnly/)
  f.add('goal/change', { goal: { phase: 'blocked' } })
  await assert.rejects(preview(s, 'a', 'assistant', 'msg1', signal), /goal/)
  f.add('turn/start', { turn: 4 })
  await assert.rejects(preview(s, 'a', 'user', 'req1', signal), /busy/)
  assert.equal(f.calls.length, 0)
})
test('first prompt never reuses an existing blank or forks at a negative offset', async () => {
  const { s, signal, calls } = sample()
  const p = await preview(s, 'a', 'user', 'req0', signal)
  assert.equal(p.source.point, undefined)
  s.sessions.create = async () => 'a'
  await assert.rejects(startEmpty(s, p, signal), /uncertain/)
  assert.equal(calls.length, 0)
})
test('composer fill respects existing text, attachments, chips and pending submissions', () => {
  const empty = { phase: 'plain', draft: '', attachmentIds: [], queue: [], occurrences: [] }
  let writes = 0
  for (const state of [
    { draft: 'existing' },
    { phase: 'sending' },
    { attachmentIds: ['x'] },
    { occurrences: ['x'] },
    { queue: ['x'] },
    {},
  ]) {
    const value = { ...empty, ...state }
    const input = {
      state: { getSnapshot: () => value },
      setDraft: (t) => {
        value.draft = t
        writes++
      },
    }
    assert.equal(fillDraft(input, 'edited'), Object.keys(state).length === 0)
  }
  assert.equal(writes, 1)
})
