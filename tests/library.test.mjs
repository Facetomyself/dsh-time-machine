import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { createLibrary, checkpointPoints, directory, readAudit } from '../src/library.js'
import { pathsOf, saveCommand, receiptOf, nextCommand } from '../src/files.js'
import { fake } from './fixture.mjs'

function memory() {
  const all = new Map()
  const store = {
    key: (i) => [...all.keys()][i],
    get length() {
      return all.size
    },
    getItem: (k) => all.get(k),
    setItem: (k, v) => all.set(k, v),
    removeItem: (k) => all.delete(k),
  }
  const events = new EventTarget()
  return { all, events, open: () => createLibrary(() => store, events) }
}
const point = { end: 42, time: 10, turn: 2, text: 'do not store' }
const hash = '1'.repeat(64)
test('local indexes survive reload without conversation data', () => {
  const storage = memory(),
    lib = storage.open()
  assert(lib.link('demo', 'next', point))
  assert(lib.mark('demo', point, ' QA '))
  assert(lib.file('demo', 2, hash))
  assert(![...storage.all.values()].join('').includes(point.text))
  const copy = storage.open().getSnapshot()
  assert.equal(copy.links[0].child, 'next')
  assert.equal(copy.marks[0].note, 'QA')
  assert.equal(copy.files[0].turn, 2)
  lib.forget('demo', 42)
  lib.unlinkFile(hash)
  assert.equal(storage.all.size, 1)
})
test('storage errors are nonfatal and stale data is ignored', () => {
  const storage = memory()
  storage.all.set('dsh-time-machine/1/mark/a/5', 'not JSON')
  storage.all.set('unrelated', '!')
  const lib = storage.open()
  assert(lib.getSnapshot().warning)
  assert.equal(lib.getSnapshot().marks.length, 0)
  assert.equal(lib.link('a', 'a', point), false)
  assert.equal(lib.mark('x', point, 'x'.repeat(121)), false)
  const blocked = createLibrary(() => {
    throw Error('blocked')
  }, new EventTarget())
  assert.equal(blocked.file('a', 1, hash), false)
})
test('tab updates subscribe and detach', () => {
  const storage = memory()
  let times = 0
  const sub = storage.open().subscribe(() => times++)
  storage.events.dispatchEvent(new Event('storage'))
  sub()
  storage.events.dispatchEvent(new Event('storage'))
  assert.equal(times, 1)
})
test('closed automatic checkpoints do not duplicate reasons', () => {
  const turns = Array.from({ length: 20 }, (_, i) => ({
    ...point,
    turn: i + 1,
    phase: i < 12 ? 'none' : 'active',
    reason: i === 9 ? 'error' : 'completed',
  }))
  const pts = checkpointPoints({ turns })
  assert.deepEqual(
    pts.map((p) => p.turn),
    [20, 13, 10],
  )
  assert.match(pts[2].why, /异常/)
})
test('directory separates archive membership from group mismatch', () => {
  const { list, groups } = fake()
  groups.archivedSessionIds.push('a')
  groups.items[0].sessionIds = []
  const [r] = directory(list, groups)
  assert.equal(r.archived, true)
  assert.equal(r.issue, '未分组')
  list.byId.a.origin = 'subagent'
  assert.deepEqual(directory(list, groups), [])
})
test('audit receipts are identity-bound and strip private extras', () => {
  const x = {
    schema: 'tm-audit-1',
    id: 'a',
    sha256: hash,
    stage: 'verified',
    backupVerified: true,
    ok: true,
    turns: 1,
    events: 10,
    extra: 'hidden',
  }
  assert(!('extra' in readAudit(x, 'a')))
  assert.throws(() => readAudit({ ...x, backupVerified: false }, 'a'))
  assert.throws(() => readAudit({ ...x, stage: 'frames' }, 'a'))
  assert.throws(() => readAudit(x, 'z'))
  assert.throws(() => readAudit({ ...x, sha256: 'x' }, 'a'))
})
test('path validation excludes shell metacharacters, traversal and duplicate arguments', () => {
  for (const path of [
    '../app.js',
    'file;echo x',
    '--help',
    '/tmp/app.js',
    'a.js\na.js',
    'src/a\nb;',
    'foo`id`',
    'a$(ls)',
    'x\\f.js',
    'a b.js',
    '',
  ])
    assert.throws(() => pathsOf(path))
  assert.throws(() => saveCommand('bad id', 1, 'a.js'))
  assert.match(saveCommand('abc', 3, 'a.js', true), /^dsh-time-watch /)
})
test('restore command only for the exact preview selection and bound snapshot', async () => {
  const files = ['a.js', 'b.js'].map((path) => ({
    path,
    changed: true,
    diff: 'line',
    current: { bytes: 4, sha256: hash },
    saved: { bytes: 4, sha256: '2'.repeat(64) },
  }))
  const r = { id: hash, files, session: 'a', turn: 2, preview: hash }
  r.head = null
  r.basis = hash
  r.preview = digest(r)
  const parsed = await receiptOf(r, 'a', 2)
  await assert.rejects(() =>
    receiptOf({ ...r, files: [{ ...files[0], diff: 'modified' }, files[1]] }, 'a', 2),
  )
  assert.match(nextCommand(parsed, ['a.js']), /snapshot diff /)
  assert.match(nextCommand(parsed, ['a.js', 'b.js']), /restore .* --expect /)
  for (const key of ['a.js;', 'z.js', '-n']) assert.throws(() => nextCommand(parsed, [key]))
  await assert.rejects(() => receiptOf(r, 'a', 3))
  await assert.rejects(() => receiptOf(r, 'b', 2))
  await assert.rejects(() => receiptOf({ ...r, preview: '$(command)' }, 'a', 2))
})

function digest(x) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        x.basis,
        x.id,
        x.session,
        x.turn,
        x.head,
        x.files.map((f) => [
          f.path,
          f.changed,
          f.current.bytes,
          f.current.sha256,
          f.saved.bytes,
          f.saved.sha256,
          f.diff,
        ]),
      ]),
    )
    .digest('hex')
}
