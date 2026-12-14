import test from 'node:test'
import assert from 'node:assert/strict'
import { changeArchive } from '../src/actions.js'
import { directory, editableText } from '../src/library.js'
import { timeline } from '../src/history.js'
import { fake } from './fixture.mjs'

function demo() {
  const f = fake()
  const item = { ...directory(f.list, f.groups)[0], cursor: f.journal.a.length - 1 }
  return { ...f, item, signal: AbortSignal.timeout(4000) }
}
test('archive center performs passive checks and no forced stop', async () => {
  const { s, item, signal, calls } = demo()
  await changeArchive(s, item, signal)
  assert.deepEqual(calls, [['archive', 'a', { stopActivity: false }]])
})
for (const type of ['job', 'approval', 'inbox', 'newer', 'group', 'goal', 'offline'])
  test(`archive center rejects ${type}`, async () => {
    const f = demo()
    const { s, item, signal, calls, add, journal, group } = f
    if (type === 'group') group.sessionIds = []
    if (type === 'job') add('job/registered', { jobId: 'j', owner: 'a' })
    if (type === 'approval') add('approval/asked', { id: 'j' })
    if (type === 'inbox')
      add('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [{ id: 'm' }] })
    if (type === 'goal') add('goal/change', { goal: { phase: 'active' } })
    if (type === 'offline') s.api.page = async () => ({ ok: false })
    item.cursor = journal.a.length - 1
    if (type === 'newer') add('session/title')
    await assert.rejects(changeArchive(s, item, signal))
    assert.equal(calls.length, 0)
  })
test('unarchive changes just the archive flag', async () => {
  const { s, groups, item, signal } = demo()
  groups.archivedSessionIds.push('a')
  item.archived = true
  s.workspaces.unarchiveSession = async () => {
    groups.archivedSessionIds = []
  }
  s.api.page = async () => assert.fail('No need to fetch messages')
  await changeArchive(s, item, signal)
  assert.deepEqual(groups.archivedSessionIds, [])
})
test('draft reads entire long user text, never a truncated preview or attachment', async () => {
  const { journal, s, signal } = demo()
  const msg = journal.a[1].data.content
  msg[0].text = 'X'.repeat(600)
  const p = timeline(journal.a).turns[0]
  assert.equal(p.text.length, 240)
  assert.equal((await editableText(s.api, 'a', p, signal)).length, 600)
  msg.push({ type: 'file' })
  await assert.rejects(editableText(s.api, 'a', p, signal))
})
