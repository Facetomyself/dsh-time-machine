// Run with Node 24 and a local DSH installation. No profile or server is started.
import assert from 'node:assert/strict'
import { lstat, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
import test from 'node:test'
import { loadHost, withStore, appendTurn, persist } from './support.mjs'

async function readSession(store, id, { Session, interruptedTurnClosers }) {
  const handle = await store.open(id, 'read')
  try {
    const { events, eventState } = await handle.read()
    assert.deepEqual(interruptedTurnClosers(events), [])
    const session = Session.fromRestore(
      id,
      events,
      handle.header,
      handle.inheritedEventCount,
      eventState,
    )
    return { events, session, messages: session.deriveMessages() }
  } finally {
    await handle.close()
  }
}

async function sourceBytes(store, id, root) {
  const { location } = await store.stat(id)
  const path = await realpath(location.path)
  assert.ok(path.startsWith(root + sep))
  return readFile(path)
}

test('native ordinary fork keeps exactly the first complete turn after a cold reopen', async (t) => {
  const parent = await realpath(tmpdir())
  const prefix = 'dsh-fork-'
  const temp = await mkdtemp(join(parent, prefix))
  const initial = await lstat(temp)
  try {
    assert.ok(initial.isDirectory())
    assert.equal(initial.mode & 0o077, 0)
    const host = await loadHost(temp)
    t.diagnostic(`DSH ${host.version}, Node ${process.version}, JSONL/Zstd`)
    const { Session, SESSION_FORMAT_VERSION, buildForkSeed } = host.session
    const root = join(temp, 'sessions')
    const header = (id, isSeeded) => ({
      id,
      isSeeded,
      version: SESSION_FORMAT_VERSION,
      cwd: temp,
      createdAt: Date.now(),
      delegationDepth: 0,
    })
    const source = Session.create('source', undefined, header('source', false))
    const first = appendTurn(source, host.llm, 1)
    const both = [...first, ...appendTurn(source, host.llm, 2)]
    const messages = source.deriveMessages()
    assert.deepEqual(
      messages.map((m) => m.content[0].text),
      ['Question 1', 'Answer 1', 'Question 2', 'Answer 2'],
    )

    const before = await withStore(host, root, async (store) => {
      await persist(store, source, both)
      const bytes = await sourceBytes(store, source.id, root)
      const { events } = await readSession(store, source.id, host.session)
      assert.deepEqual(events, both)
      const boundary = events.find((event) => event.type === 'turn/end').seq
      const seed = buildForkSeed(events, boundary)
      const child = Session.create('branch', seed, header('branch', true), boundary + 1)
      await persist(store, child, seed)
      return bytes
    })

    // A new context must discover both artifacts without the writer's index.
    await withStore(host, root, async (store) => {
      assert.deepEqual((await store.list()).map((row) => row.header.id).sort(), [
        'branch',
        'source',
      ])
      const original = await readSession(store, 'source', host.session)
      const branch = await readSession(store, 'branch', host.session)
      assert.deepEqual(original.session.header, source.header)
      assert.equal(original.session.inheritedEventCount, 0)
      assert.deepEqual(original.events, both)
      assert.deepEqual(original.messages, messages)
      assert.deepEqual(await sourceBytes(store, source.id, root), before)
      assert.equal(branch.session.header.isSeeded, true)
      assert.equal(branch.session.header.origin, undefined)
      assert.equal(branch.session.header.parentSession, undefined)
      assert.equal(branch.session.inheritedEventCount, first.length)
      assert.deepEqual(branch.events.slice(0, first.length), first)
      // The only child-owned event at a closed boundary is the native cut marker.
      assert.equal(branch.events.length, first.length + 1)
      assert.equal(branch.events.at(-1).type, 'session/end-seed')
      assert.deepEqual(branch.events.at(-1).data, { inherited: true })
      assert.deepEqual(branch.messages, messages.slice(0, 2))
    })
  } finally {
    const target = await realpath(temp)
    assert.equal(target, temp)
    assert.equal(dirname(target), parent)
    assert.ok(basename(target).startsWith(prefix))
    const current = await lstat(target)
    assert.ok(current.isDirectory() && current.dev === initial.dev && current.ino === initial.ino)
    await rm(target, { recursive: true })
  }
})
