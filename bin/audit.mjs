#!/usr/bin/env node
// Offline only. Do not boot a profile, open a writer or publish a session.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants as fs } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readFile, realpath, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { constants as z, zstdDecompressSync } from 'node:zlib'

const report = { schema: 'tm-audit-1', id: null, sha256: null, ok: false, stage: 'arguments' }
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')
const canonical = (path) => isAbsolute(path) && resolve(path) === path
const inside = (base, path) => path === base || path.startsWith(join(base, sep))
const overlaps = (a, b) => inside(a, b) || inside(b, a)
const MiB = 1024 ** 2

function argumentsOf(argv) {
  const args = Object.create(null)
  assert.equal(argv.length, 10)
  for (let i = 0; i < argv.length; i += 2) {
    assert.match(argv[i], /^--(source|id|cwd|sha256|backup)$/)
    const key = argv[i].slice(2)
    assert.ok(!(key in args))
    args[key] = argv[i + 1]
  }
  assert.match(args.id, /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/)
  assert.match(args.sha256, /^[a-f0-9]{64}$/)
  report.id = args.id
  report.sha256 = args.sha256
  assert.ok([args.source, args.backup, args.cwd].every(canonical))
  assert.match(basename(args.source), /\.zstd(?:\.bak[A-Za-z0-9._-]*)?$/)
  return args
}

async function privateDir(path) {
  assert.equal(await realpath(path), path)
  const stat = await lstat(path)
  assert.ok(stat.isDirectory() && stat.uid === process.getuid() && (stat.mode & 0o7777) === 0o700)
}

async function checkIsolation({ source, backup, id }) {
  await privateDir(backup)
  const sessionDir = dirname(source)
  const roots = [sessionDir, join(homedir(), '.dsh', 'sessions')]
  if (process.env.DSH_HOME) roots.push(resolve(process.env.DSH_HOME, 'sessions'))
  if (process.env.DSH_TIME_SESSIONS_ROOT) roots.push(resolve(process.env.DSH_TIME_SESSIONS_ROOT))
  // Recognize a native <root>/<project>/<id>/session.v4.jsonl.zstd path as well.
  if (basename(sessionDir) === id) roots.push(dirname(dirname(sessionDir)))
  for (const path of roots) {
    assert.ok(!overlaps(path, backup))
    try {
      assert.ok(!overlaps(await realpath(path), backup))
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
}

const identity = (st) => [
  st.dev,
  st.ino,
  st.mode,
  st.uid,
  st.nlink,
  st.size,
  st.mtimeNs,
  st.ctimeNs,
]

// Reject special files, shared files and changed names or contents. A fixed read
// bound keeps a growing source from exhausting memory while it is being checked.
async function readStable(path, expected) {
  assert.equal(await realpath(path), path)
  const initial = await lstat(path, { bigint: true })
  assert.ok(initial.isFile() && initial.uid === BigInt(process.getuid()))
  assert.ok(initial.nlink === 1n && (initial.mode & 0o077n) === 0n)
  assert.ok(initial.size > 0n && initial.size <= BigInt(64 * MiB))
  const stamp = identity(initial)
  if (expected) assert.deepEqual(stamp, expected)
  const handle = await open(path, fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK | fs.O_NOATIME)
  try {
    assert.deepEqual(identity(await handle.stat({ bigint: true })), stamp)
    const bytes = Buffer.alloc(Number(initial.size))
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      assert.ok(bytesRead > 0)
      offset += bytesRead
    }
    assert.deepEqual(identity(await handle.stat({ bigint: true })), stamp)
    assert.deepEqual(identity(await lstat(path, { bigint: true })), stamp)
    assert.equal(await realpath(path), path)
    return { stamp, bytes }
  } finally {
    await handle.close()
  }
}

async function preserve(path, bytes) {
  await writeFile(path, bytes, { flag: 'wx', mode: 0o600, flush: true })
  const copy = await readStable(path)
  assert.ok(copy.bytes.equals(bytes))
  return copy.stamp
}

// RFC 8878, section 3.1.1. Delimit each frame before asking Node's Zstd
// decoder to verify it: a prefix-tolerant session reader is not a tail check.
function frameEnd(input, start) {
  assert.equal(input.readUInt32LE(start), 0xfd2fb528)
  const flags = input.readUInt8(start + 4)
  assert.equal(flags & 0x1c, 4) // checksum required; reserved bits clear
  const single = Boolean(flags & 0x20)
  const dictBytes = [0, 1, 2, 4][flags & 3]
  const sizeBytes = [Number(single), 2, 4, 8][flags >>> 6]
  let cursor = start + 5 + Number(!single) + dictBytes + sizeBytes
  for (;;) {
    const block = input.readUIntLE(cursor, 3)
    const type = (block >>> 1) & 3
    assert.notEqual(type, 3)
    cursor += 3 + (type === 1 ? 1 : block >>> 3)
    if (block & 1) break
  }
  assert.ok(cursor + 4 <= input.length)
  return cursor + 4
}

function verifyFrames(input, { id, cwd }) {
  let frames = 0,
    rows = 0,
    remaining = 256 * MiB,
    lastByte
  const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  for (let start = 0; start < input.length; ) {
    assert.ok(++frames <= 100000 && remaining > 0)
    const end = frameEnd(input, start)
    const plain = zstdDecompressSync(input.subarray(start, end), {
      maxOutputLength: remaining,
      params: { [z.ZSTD_d_windowLogMax]: 27 },
    })
    remaining -= plain.length
    assert.ok(plain.length > 0)
    const text = utf8.decode(plain, { stream: true })
    if (frames === 1) {
      assert.equal(plain.indexOf(10), plain.length - 1)
      const header = JSON.parse(text)
      assert.ok(header.type === 'session' && header.version === 4)
      assert.ok(header.id === id && header.cwd === cwd)
    } else {
      for (let i = plain.indexOf(10); i >= 0; i = plain.indexOf(10, i + 1)) rows++
    }
    lastByte = plain.at(-1)
    start = end
  }
  utf8.decode()
  assert.equal(lastByte, 10)
  return { frames, rows }
}

async function loadHost(dir) {
  assert.equal(process.versions.node.split('.')[0], '24')
  let root = process.env.DSH_ROOT
  if (!root) {
    const globalRoot = execFileSync(
      'npm',
      [
        'root',
        '-g',
        '--offline',
        '--no-update-notifier',
        '--logs-max=0',
        '--cache',
        join(dir, 'npm-cache'),
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim()
    root = join(globalRoot, '@deepseek-ai', 'dsh')
  }
  const manifest = resolve(root, 'package.json')
  const { name, version } = JSON.parse(await readFile(manifest, 'utf8'))
  assert.equal(name, '@deepseek-ai/dsh')
  assert.equal(version, '0.2.2-rc.1')
  const require = createRequire(manifest)
  const load = (pkg) => import(pathToFileURL(require.resolve(`@deepseek-ai/${pkg}`)))
  for (const pkg of ['dsh-session', 'dsh-session-persistence-jsonl', 'dsh-goal']) {
    assert.equal(require(`@deepseek-ai/${pkg}/package.json`).version, version)
  }
  const { Context } = await load('cordis')
  const plugin = await load('dsh-session-persistence-jsonl')
  const { Session, SESSION_FORMAT_VERSION, interruptedTurnClosers } = await load('dsh-session')
  assert.equal(SESSION_FORMAT_VERSION, 4)
  const { currentSessionMessageProjections } = await load(
    'dsh-session-format-catalog/message-projections',
  )
  const { goalProjectionDefinition, foldGoal } = await load('dsh-goal')
  return {
    Context,
    plugin,
    Session,
    interruptedTurnClosers,
    currentSessionMessageProjections,
    goalProjectionDefinition,
    foldGoal,
  }
}

function checkGoal(events, { goalProjectionDefinition: def, foldGoal }) {
  const state = events.reduce(def.apply, def.init())
  assert.equal(state.failure, null)
  const { goal, roundsStarted, createdAt, updatedAt } = foldGoal(events)
  assert.deepEqual(state.current, goal ? { goal, roundsStarted, createdAt, updatedAt } : null)
  const phase = goal?.phase ?? null
  assert.ok([null, 'active', 'paused', 'complete', 'blocked'].includes(phase))
  return phase
}

function checkTurns(events) {
  let turn = null,
    step = null,
    turns = 0
  for (const { type, data } of events) {
    if (type === 'turn/start') {
      assert.ok(turn === null && Number.isSafeInteger(data.turn))
      turn = data.turn
    } else if (type === 'step/start') {
      assert.ok(
        turn !== null && turn === data.turn && step === null && Number.isSafeInteger(data.step),
      )
      step = data.step
    } else if (type === 'step/end') {
      assert.ok(step !== null && step === data.step && turn === data.turn)
      step = null
    } else if (type === 'turn/end') {
      assert.ok(turn !== null && turn === data.turn && step === null)
      turn = null
      turns++
    }
  }
  assert.ok(turn === null && step === null)
  return turns
}

async function replay(store, host, path, { id, cwd }, rows) {
  report.stage = 'list'
  const listed = await store.list()
  assert.equal(listed.length, 1)
  const [entry] = listed
  assert.ok(entry.header.id === id && entry.header.cwd === cwd && entry.header.version === 4)
  assert.ok(entry.location.path === path && entry.formatStatus === 'current')
  report.stage = 'stat'
  const stat = await store.stat(id)
  assert.deepEqual(stat.header, entry.header)
  assert.ok(stat.location.path === path && stat.revision === entry.revision)
  report.stage = 'open'
  const handle = await store.open(id, 'read')
  try {
    assert.deepEqual(handle.header, stat.header)
    report.stage = 'read'
    const { events, eventState } = await handle.read()
    assert.equal(events.length, rows)
    const inherited = handle.inheritedEventCount
    if (!handle.header.isSeeded) assert.equal(inherited, 0)
    const marker = events.findLastIndex(
      (e) => e.type === 'session/end-seed' && e.data.inherited === true,
    )
    assert.equal(marker, handle.header.isSeeded ? inherited : -1)
    report.stage = 'replay'
    const restored = host.Session.fromRestore(
      id,
      events,
      handle.header,
      inherited,
      eventState,
      host.currentSessionMessageProjections,
    )
    const messages = restored.deriveMessages().length
    report.stage = 'goal'
    const goal = checkGoal(events, host)
    report.stage = 'tail'
    assert.equal(host.interruptedTurnClosers(events).length, 0)
    return { events: events.length, turns: checkTurns(events), messages, inherited, goal }
  } finally {
    await handle.close()
  }
}

async function inspect(dir, args, bytes) {
  report.stage = 'frames'
  const { frames, rows } = verifyFrames(bytes, args)
  report.stage = 'runtime'
  const host = await loadHost(dir)
  const root = join(dir, 'readback')
  const ctx = new host.Context()
  const fiber = ctx.plugin(host.plugin, { root, compression: 'zstd', listConcurrency: 1 })
  try {
    await fiber.await()
    report.stage = 'isolation'
    const store = ctx.sessionPersistence
    const { path } = store.locate({ id: args.id, cwd: args.cwd })
    assert.ok(canonical(path) && inside(root, path) && basename(path) === 'session.v4.jsonl.zstd')
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    await privateDir(dirname(path))
    const stamp = await preserve(path, bytes)
    const result = await replay(store, host, path, args, rows)
    report.stage = 'stability'
    assert.equal(digest((await readStable(path, stamp)).bytes), args.sha256)
    return { frames, ...result }
  } finally {
    await fiber.dispose()
  }
}

async function audit(args) {
  assert.equal(process.platform, 'linux')
  process.umask(0o077)
  report.stage = 'isolation'
  await checkIsolation(args)
  report.stage = 'source'
  const source = await readStable(args.source)
  report.stage = 'digest'
  assert.equal(digest(source.bytes), args.sha256)
  report.stage = 'backup'
  await privateDir(args.backup)
  const dir = await mkdtemp(join(args.backup, 'audit-'))
  await privateDir(dir)
  report.backup = basename(dir)
  const original = join(dir, 'session.v4.jsonl.zstd')
  const stamp = await preserve(original, source.bytes)
  try {
    const result = await inspect(dir, args, source.bytes)
    Object.assign(report, result)
  } finally {
    const stage = report.stage
    report.stage = 'backup-stability'
    assert.equal(digest((await readStable(original, stamp)).bytes), args.sha256)
    report.backupVerified = true
    report.stage = 'source-stability'
    assert.equal(digest((await readStable(args.source, source.stamp)).bytes), args.sha256)
    report.stage = stage
  }
}

try {
  await audit(argumentsOf(process.argv.slice(2)))
  report.stage = 'verified'
  report.ok = true
} catch {
  // Native errors may include message content or filesystem paths.
  process.exitCode = 1
}
process.stdout.write(`${JSON.stringify(report)}\n`)
