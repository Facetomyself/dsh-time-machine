import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, watch } from 'node:fs'
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { constants as z, zstdCompressSync } from 'node:zlib'
import { loadHost, withStore, appendTurn, persist } from './support.mjs'

const command = fileURLToPath(new URL('../bin/audit.mjs', import.meta.url))
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const frame = (text, checksum = 1) =>
  zstdCompressSync(text, { params: { [z.ZSTD_c_checksumFlag]: checksum } })
const id = 'local-fixture'
const file = 'session.v4.jsonl.zstd'
const supported = process.platform === 'linux' && process.versions.node.startsWith('24.')

async function fixture(t) {
  const parent = await realpath(tmpdir())
  const temp = await mkdtemp(join(parent, 'tm-audit-test-'))
  const initial = await lstat(temp)
  t.after(async () => {
    assert.equal(await realpath(temp), temp)
    assert.equal(dirname(temp), parent)
    assert.ok(basename(temp).startsWith('tm-audit-test-'))
    const current = await lstat(temp)
    assert.ok(current.isDirectory() && current.dev === initial.dev && current.ino === initial.ino)
    await rm(temp, { recursive: true })
  })
  const cwd = join(temp, 'synthetic workspace')
  const source = join(temp, 'input', file)
  const backup = join(temp, 'offline')
  for (const path of [cwd, dirname(source), backup]) await mkdir(path, { mode: 0o700 })
  const header = { version: 4, id, createdAt: 100, cwd, isSeeded: false, delegationDepth: 0 }
  const line = JSON.stringify({ type: 'session', ...header }) + '\n'
  const env = {
    ...process.env,
    HOME: temp,
    DSH_HOME: join(temp, 'home'),
    DSH_TIME_SESSIONS_ROOT: join(temp, 'sessions'),
  }
  return { temp, cwd, source, backup, header, line, env }
}

function auditArgs(f, data, overrides) {
  const values = {
    source: f.source,
    id,
    cwd: f.cwd,
    sha256: sha(data),
    backup: f.backup,
    ...overrides,
  }
  return [command, ...Object.entries(values).flatMap(([key, value]) => [`--${key}`, value])]
}

function run(f, data, overrides = {}, extra = []) {
  const result = spawnSync(process.execPath, [...auditArgs(f, data, overrides), ...extra], {
    encoding: 'utf8',
    env: f.env,
    timeout: 30000,
  })
  assert.ifError(result.error)
  assert.equal(result.stderr, '')
  const report = JSON.parse(result.stdout)
  assert.equal(result.stdout, JSON.stringify(report) + '\n')
  assert.equal(result.status, report.ok ? 0 : 1)
  assert.equal(report.schema, 'tm-audit-1')
  assert.doesNotMatch(result.stdout, /[/\\]|Question|Answer|Keep this objective local/)
  return report
}

async function checkBackup(f, report, data) {
  assert.match(report.backup, /^audit-[a-zA-Z0-9]{6}$/)
  assert.equal(report.backupVerified, true)
  const dir = join(f.backup, report.backup)
  assert.equal(await realpath(dir), dir)
  assert.equal((await lstat(dir)).mode & 0o777, 0o700)
  const path = join(dir, file)
  assert.equal((await lstat(path)).mode & 0o777, 0o600)
  assert.deepEqual(await readFile(path), data)
  assert.deepEqual(await readFile(f.source), data)
  assert.notEqual((await lstat(path)).ino, (await lstat(f.source)).ino)
}

test(
  'audit refuses ambiguous arguments, untrusted files and overlapping roots before backup',
  { skip: !supported },
  async (t) => {
    const f = await fixture(t)
    const data = frame(f.line)
    await writeFile(f.source, data, { mode: 0o600 })
    assert.equal(run(f, data, {}, ['--id', id]).stage, 'arguments')
    assert.equal(run(f, data, { id: '../bad' }).stage, 'arguments')
    assert.equal(run(f, data, { cwd: 'relative' }).stage, 'arguments')
    assert.equal(run(f, data, { sha256: '0'.repeat(64) }).stage, 'digest')
    assert.equal(run(f, data, { backup: dirname(f.source) }).stage, 'isolation')
    const unsafe = join(f.env.DSH_TIME_SESSIONS_ROOT, 'private')
    await mkdir(unsafe, { recursive: true, mode: 0o700 })
    assert.equal(run(f, data, { backup: unsafe }).stage, 'isolation')
    await chmod(f.backup, 0o755)
    assert.equal(run(f, data).stage, 'isolation')
    await chmod(f.backup, 0o700)
    const alias = join(f.temp, 'alias')
    await symlink(f.backup, alias)
    assert.equal(run(f, data, { backup: alias }).stage, 'isolation')
    const indirect = join(dirname(f.source), 'linked.zstd')
    await symlink(f.source, indirect)
    assert.equal(run(f, data, { source: indirect }).stage, 'source')
    await chmod(f.source, 0o644)
    assert.equal(run(f, data).stage, 'source')
    await chmod(f.source, 0o600)
    await link(f.source, join(f.temp, 'other.zstd'))
    assert.equal(run(f, data).stage, 'source')
    assert.deepEqual(await readdir(f.backup), [])
    assert.deepEqual(await readFile(f.source), data)
  },
)

test(
  'audit retains verified bytes on framing errors or unavailable runtime',
  { skip: !supported },
  async (t) => {
    const f = await fixture(t)
    f.env.DSH_ROOT = join(f.temp, 'absent')
    const good = frame(f.line)
    const damaged = Buffer.from(good)
    damaged[damaged.length - 1] ^= 1
    const cases = [
      damaged,
      good.subarray(0, -1),
      frame(f.line, 0),
      frame(f.line + '{}\n'),
      frame(f.line.trimEnd()),
      Buffer.concat([good, frame('{}')]),
      Buffer.concat([good, frame('{}\n', 0)]),
      Buffer.concat([good, Buffer.from([0x28])]),
      Buffer.concat([good, frame('{}\n').subarray(0, -2)]),
      frame(f.line.replace(id, 'another')),
      frame(f.line.replace(f.cwd, 'another')),
    ]
    for (const data of cases) {
      await writeFile(f.source, data, { mode: 0o600 })
      const report = run(f, data)
      assert.equal(report.stage, 'frames')
      assert.equal(report.ok, false)
      await checkBackup(f, report, data)
    }
    await writeFile(f.source, good)
    const missing = run(f, good)
    assert.equal(missing.stage, 'runtime')
    await checkBackup(f, missing, good)
    assert.equal((await readdir(f.backup)).length, cases.length + 1)
  },
)

test('audit replays real DSH artifacts, detects open turns and invalid goal transitions', async (t) => {
  if (!supported) return t.skip('Native audit requires Linux and Node 24')
  const f = await fixture(t)
  let host
  try {
    host = await loadHost(f.temp)
  } catch (error) {
    if (error.cause?.code === 'ENOENT') return t.skip('No local DSH installation')
    throw error
  }
  if (host.version !== '0.2.2-rc.1') return t.skip('Requires DSH 0.2.2-rc.1')
  const { Session, buildForkSeed } = host.session
  const source = Session.create(id, undefined, f.header)
  const first = appendTurn(source, host.llm, 1)
  const second = appendTurn(source, host.llm, 2)
  const change = source.append('goal/change', {
    kind: 'goal/change',
    version: 1,
    operation: 'create',
    roundsStarted: 0,
    createdAt: 100,
    updatedAt: 100,
    goal: {
      id: 'fixture-goal',
      revision: 1,
      phase: 'active',
      objective: 'Keep this objective local',
      maxGoalRounds: 10,
    },
  })
  const complete = [...first, ...second, change]
  const seed = buildForkSeed(complete, first.at(-1).seq)
  const branch = Session.create(id, seed, { ...f.header, isSeeded: true }, first.length)
  const badChange = structuredClone(change)
  badChange.data.goal.revision = 2
  const cases = [
    {
      session: branch,
      events: seed,
      stage: 'verified',
      turns: 1,
      goal: null,
      inherited: first.length,
    },
    { session: source, events: first.slice(0, -1), stage: 'tail' },
    { session: source, events: [...first, ...second, badChange], stage: 'goal' },
    {
      session: source,
      events: complete,
      stage: 'verified',
      turns: 2,
      goal: 'active',
      inherited: 0,
    },
  ]
  for (const [i, scenario] of cases.entries()) {
    const { session, events, stage } = scenario
    const data = await withStore(host, join(f.temp, `native-${i}`), async (store) => {
      await persist(store, session, events)
      return readFile((await store.stat(id)).location.path)
    })
    await writeFile(f.source, data, { mode: 0o600 })
    const report = run(f, data)
    assert.equal(report.stage, stage)
    assert.equal(report.id, id)
    assert.equal(report.sha256, sha(data))
    assert.equal(report.ok, stage === 'verified')
    await checkBackup(f, report, data)
    if (report.ok) {
      assert.equal(report.events, events.length)
      assert.equal(report.turns, scenario.turns)
      assert.equal(report.goal, scenario.goal)
      assert.equal(report.inherited, scenario.inherited)
      assert.equal(report.messages, scenario.turns * 2)
      assert.ok(report.frames >= 2)
    }
  }

  // Change only metadata on a disposable input after its digest was accepted.
  // Even a byte-identical source must fail the end-of-run stability check.
  const data = await readFile(f.source)
  const watcher = watch(f.backup)
  try {
    watcher.once('change', () => chmodSync(f.source, 0o400))
    const result = await new Promise((done) => {
      execFile(
        process.execPath,
        auditArgs(f, data),
        { env: f.env, timeout: 30000 },
        (error, stdout, stderr) => done({ error, stdout, stderr }),
      )
    })
    assert.equal(result.error?.code, 1)
    assert.equal(result.stderr, '')
    const report = JSON.parse(result.stdout)
    assert.equal(report.stage, 'source-stability')
    assert.equal(report.ok, false)
    await checkBackup(f, report, data)
  } finally {
    watcher.close()
  }
})
