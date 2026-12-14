import test from 'node:test'
import assert from 'node:assert/strict'
import { fake } from './fixture.mjs'
import {
  versionTree,
  compareTurns,
  readComparison,
  renameVersion,
  openVersion,
} from '../src/versions.js'

function sample() {
  const f = fake()
  for (const id of ['b', 'c', 'd', 'e']) {
    f.list.ids.push(id)
    f.list.byId[id] = { ...f.list.byId.a, id, title: `分支 ${id}`, parentId: 'a' }
    f.group.sessionIds.push(id)
    f.journal[id] = structuredClone(f.journal.a)
  }
  return f
}
const edge = (parent, child, turn = 1) =>
  Object.freeze({ parent, child, end: 5 * turn - 1, turn, createdAt: 1 })
const links = Object.freeze([edge('b', 'd'), edge('a', 'b'), edge('a', 'c', 2)])
const signal = () => new AbortController().signal

test('tree walks up, across and down only confirmed links; unrelated sessions remain selectable', () => {
  const { s } = sample()
  const tree = versionTree(s, 'd', links)
  assert.deepEqual(
    tree.nodes.map((n) => [n.id, n.depth, n.link?.turn]),
    [
      ['a', 0, undefined],
      ['b', 1, 1],
      ['d', 2, 1],
      ['c', 1, 2],
    ],
  )
  assert.equal(tree.owner, 'demo')
  assert.ok(tree.choices.has('e'))
  assert.deepEqual(
    versionTree(s, 'e', links).nodes.map((n) => n.id),
    ['e'],
  )
  assert.deepEqual(
    versionTree(s, 'b').nodes.map((n) => n.id),
    ['b'],
  )
})

test('archived and missing ancestors remain marked; no name or action for an inaccessible row', () => {
  const { s, list, groups } = sample()
  list.ids.splice(list.ids.indexOf('b'), 1)
  groups.archivedSessionIds.push('a', 'b')
  const { nodes, choices } = versionTree(s, 'd', links)
  assert.equal(nodes[0].archived, true)
  assert.equal(nodes[1].archived, true)
  assert.equal(nodes[1].missing, true)
  assert.equal(nodes[1].title, undefined)
  assert.equal(choices.has('b'), false)
  assert.equal(nodes[2].link.parent, 'b')
})

test('duplicate edges do not duplicate rows and contradictory parents or cycles are not guessed', () => {
  const { s } = sample()
  assert.equal(versionTree(s, 'a', [...links, edge('a', 'b')]).nodes.length, 4)
  const cycle = versionTree(s, 'd', [...links, edge('b', 'a')])
  assert.equal(cycle.issue, 'conflict')
  assert.deepEqual(
    cycle.nodes.map((n) => n.id),
    ['d'],
  )
  const conflict = versionTree(s, 'b', [...links, edge('c', 'b')])
  assert.equal(conflict.issue, 'conflict')
  assert.deepEqual(
    conflict.nodes.map((n) => n.id),
    ['b', 'd'],
  )
})

test('cross-workspace, ambiguous, blank, agent and stale rows are excluded before any reads', async () => {
  const { s, groups, list, group } = sample()
  groups.items.push({ ...group, workspaceId: 'other', sessionIds: ['b'] })
  list.byId.c.blank = true
  list.byId.d.cwd = 'elsewhere'
  list.byId.e.origin = 'subagent'
  let reads = 0
  s.api.page = () => {
    reads++
  }
  assert.deepEqual([...versionTree(s, 'a', links).choices.keys()], ['a'])
  group.sessionIds.splice(group.sessionIds.indexOf('b'), 1)
  await assert.rejects(readComparison(s, 'a', 'demo', 'a', 'b', signal()), { code: 'group' })
  await assert.rejects(readComparison(s, 'a', 'demo', 'a', 'a', signal()), { code: 'invalid' })
  assert.equal(reads, 0)
  groups.state = 'loading'
  assert.equal(versionTree(s, 'a', links).issue, 'unavailable')
  assert.equal(versionTree(s, 'a', links).choices.size, 0)
})

test('any two eligible sessions compare by closed-turn position with a narrow output allowlist', async () => {
  const { s, journal, calls } = sample()
  journal.c[1].data.content.push({ type: 'reasoning', text: 'internal data' })
  journal.c[2].data.arguments = 'different private arguments'
  journal.c[3].data.message.content[0].text = 'different answer'
  journal.c[6].data.content[0].text = '新'.repeat(300)
  journal.e.length = 10
  journal.e.push({ type: 'turn/start', seq: 10, data: { turn: 3 } })
  const result = await readComparison(s, 'a', 'demo', 'c', 'e', signal())
  const { a, b, same, differences, open } = result
  assert.deepEqual([a, b, same, open], [3, 2, 1, true])
  assert.deepEqual(
    differences.map((x) => x.position),
    [2, 3],
  )
  assert.equal(differences[1].right, null)
  assert.deepEqual(differences[0].left, {
    turn: 2,
    human: true,
    text: '新'.repeat(240),
    reason: '完成',
    tools: 1,
  })
  assert.doesNotMatch(JSON.stringify(result), /internal|arguments|hidden|answer/)
  assert.deepEqual(calls, [])
})

test('equality only covers the declared summary fields, not event positions or text tails', () => {
  const first = { turn: 1, human: true, text: 'a'.repeat(240), reason: 'completed', tools: 1 }
  const log = (turns) => ({ turns, open: false })
  const left = log([first])
  assert.equal(compareTurns(left, log([{ ...first, text: first.text + 'x', end: 9 }])).same, 1)
  for (const change of [{ reason: 'error' }, { turn: 2 }, { human: false }, { tools: 0 }]) {
    assert.equal(compareTurns(left, log([{ ...first, ...change }])).same, 0)
  }
  const extra = compareTurns(log([]), log([{ ...first, human: false, text: 'internal' }]))
  assert.equal(extra.differences[0].left, null)
  assert.equal(extra.differences[0].right.text, '')
  assert.deepEqual(compareTurns(log([]), log([])).differences, [])
})

test('cancel or workspace changes invalidate in-flight reads even on a late reply', async () => {
  for (const cancel of [true, false]) {
    const { s, group } = sample()
    const stop = new AbortController()
    const result = readComparison(s, 'a', 'demo', 'b', 'c', stop.signal)
    if (cancel) stop.abort()
    else group.sessionIds.splice(group.sessionIds.indexOf('b'), 1)
    await assert.rejects(result, cancel ? { name: 'AbortError' } : { code: 'group' })
  }
})

test('read failure aborts the other page request and never yields a partial diff', async () => {
  const { s } = sample()
  let other
  s.api.page = async ({ address }, request) => {
    if (address.sessionId === 'b') return { ok: false }
    other = request
    return new Promise((_, reject) =>
      request.addEventListener('abort', () => reject(request.reason)),
    )
  }
  await assert.rejects(readComparison(s, 'a', 'demo', 'b', 'c', signal()), { code: 'read' })
  assert.ok(other.aborted)
})

test('open is explicit and rechecks current grouping and archive state', async () => {
  const { s, groups, group, calls } = sample()
  const { owner } = versionTree(s, 'a', links)
  groups.archivedSessionIds.push('b')
  group.sessionIds.splice(group.sessionIds.indexOf('c'), 1)
  await assert.rejects(openVersion(s, 'a', owner, 'b'), { code: 'open' })
  await assert.rejects(openVersion(s, 'a', owner, 'c'), { code: 'group' })
  assert.deepEqual(calls, [])
  await openVersion(s, 'a', owner, 'd')
  assert.deepEqual(calls, [['open', 'd']])
})

test('rename requires an accepted title and event position, then refreshes exactly once', async () => {
  const { s, calls, list } = sample()
  s.api.rename = async (payload) => {
    calls.push(payload)
    return { ok: true, value: { title: '新版', seq: 9 } }
  }
  s.sessions.refresh = async () => {
    calls.push('refresh')
    list.byId.b.title = '新版'
  }
  assert.deepEqual(await renameVersion(s, 'a', 'demo', 'b', ' 新版 '), {
    title: '新版',
    synced: true,
  })
  assert.deepEqual(calls, [{ sessionId: 'b', title: '新版' }, 'refresh'])
})

test('rename rejects invalid, unavailable and archived targets; ambiguous replies never trigger refresh', async () => {
  const { s, groups, calls } = sample()
  s.api.rename = async () => calls.push('rename')
  s.sessions.refresh = async () => calls.push('refresh')
  for (const name of ['', '   ', '分支 b', 'x'.repeat(121)])
    await assert.rejects(renameVersion(s, 'a', 'demo', 'b', name), { code: 'title' })
  groups.archivedSessionIds.push('b')
  await assert.rejects(renameVersion(s, 'a', 'demo', 'b', '新版'), { code: 'busy' })
  await assert.rejects(renameVersion(s, 'a', 'other', 'c', '新版'), { code: 'group' })
  for (const response of [{ ok: false }, { ok: true, value: { title: '新版' } }]) {
    s.api.rename = async () => response
    await assert.rejects(renameVersion(s, 'a', 'demo', 'c', '新版'), { code: 'uncertain' })
  }
  assert.deepEqual(calls, [])
})

test('failed projection refresh reports a committed but unsynced title without replaying', async () => {
  const { s, calls } = sample()
  s.api.rename = async () => {
    calls.push('rename')
    return { ok: true, value: { title: '新版', seq: 9 } }
  }
  s.sessions.refresh = async () => {
    throw Error('offline')
  }
  assert.deepEqual(await renameVersion(s, 'a', 'demo', 'b', '新版'), {
    title: '新版',
    synced: false,
  })
  assert.deepEqual(calls, ['rename'])
})
