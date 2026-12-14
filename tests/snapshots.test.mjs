// SPDX-License-Identifier: MIT
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const cli = new URL('../bin/snapshots.mjs', import.meta.url)
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const idPattern = /^[a-f0-9]{64}$/
const mode = (path) => fs.statSync(path).mode & 0o777
const inode = (path) => fs.statSync(path, { bigint: true }).ino
const read = (file) => fs.readFileSync(file, 'utf8')
const write = (file, text) => fs.writeFileSync(file, text, { mode: 0o600 })
const restoreArgs = (id, preview, ...paths) => ['restore', id, '--expect', preview, '--', ...paths]
const receipt = ({ basis, id, session, turn, head, files }) =>
  sha(
    JSON.stringify([
      basis,
      id,
      session,
      turn,
      head,
      files.map(({ path, changed, current, saved, diff }) => [
        path,
        changed,
        current.bytes,
        current.sha256,
        saved.bytes,
        saved.sha256,
        diff,
      ]),
    ]),
  )

function fixture(t) {
  const parent = fs.realpathSync(tmpdir())
  const dir = fs.mkdtempSync(join(parent, 'dsh-snapshot-test-'))
  t.after(() => {
    assert.equal(dirname(dir), parent)
    assert.equal(fs.realpathSync(dir), dir)
    assert.ok(dir.startsWith(join(parent, 'dsh-snapshot-test-')))
    fs.rmSync(dir, { recursive: true })
  })
  const cwd = join(dir, 'work'),
    home = join(dir, 'home')
  for (const path of [cwd, home, join(cwd, 'src')]) fs.mkdirSync(path, 0o700)
  const at = (name) => join(cwd, name)
  const base = join(home, '.dsh-time-snapshot')
  const store = () => join(base, fs.readdirSync(base)[0])
  const copy = (id) => join(store(), `${id}.json`)
  const env = {
    HOME: home,
    PATH: '/usr/bin:/bin',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  }
  function run(args, { failure = false, inject, ...options } = {}) {
    const script = inject
      ? [
          '--input-type=module',
          '-e',
          `import fs from 'node:fs';
      process.argv.splice(1, 0, 'cli'); ${inject}; await import(${JSON.stringify(cli.href)})`,
          '--',
        ]
      : [fileURLToPath(cli)]
    const result = spawnSync(process.execPath, [...script, ...args], {
      cwd,
      env,
      encoding: 'utf8',
      timeout: 15000,
      maxBuffer: 32 * 1024 * 1024,
      ...options,
    })
    assert.ifError(result.error)
    assert.equal(result.status, failure ? 1 : 0, `${args[0]}: ${result.stderr}`)
    if (!failure) {
      assert.equal(result.stderr, '')
      return JSON.parse(result.stdout)
    }
    assert.equal(result.stdout, '')
    const reply = JSON.parse(result.stderr)
    assert.equal(typeof reply.error, 'string')
    assert.ok(!result.stderr.includes(dir))
    return reply
  }
  function git(...args) {
    const result = spawnSync('git', args, { cwd, env, encoding: 'utf8', timeout: 10000 })
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  return {
    at,
    base,
    store,
    copy,
    home,
    cwd,
    env,
    git,
    run,
    ok: (...args) => run(args),
    fail: (...args) => run(args, { failure: true }),
  }
}

test('selective restore is atomic per file, leaves new files alone, and can itself be reversed', (t) => {
  const { at, base, store, copy, ok } = fixture(t)
  assert.deepEqual(ok('list'), { snapshots: [] })
  assert.equal(fs.existsSync(base), false)
  const before = '\ufeff第一行\r\n旧值\r\n尾行',
    now = '\ufeff第一行\r\n新值\r\n尾行'
  const a = 'src/a.ts',
    b = 'empty.txt'
  write(at(a), before)
  write(at(b), '')
  const saved = ok('save', '--session', 'demo_1-X', '--turn', '7', '--', a, b)
  assert.match(saved.id, idPattern)
  assert.equal(saved.head, null)
  assert.equal(saved.session, 'demo_1-X')
  assert.equal(saved.turn, 7)
  assert.equal(saved.kind, 'save')
  assert.equal(mode(base), 0o700)
  assert.equal(mode(store()), 0o700)
  assert.equal(mode(copy(saved.id)), 0o600)
  assert.equal(sha(fs.readFileSync(copy(saved.id))), saved.id)
  assert.equal(read(copy(saved.id)).includes(at(a)), false)
  assert.deepEqual(saved.files, [
    { path: b, bytes: 0, sha256: sha('') },
    { path: a, bytes: Buffer.byteLength(before), sha256: sha(before) },
  ])
  assert.deepEqual(ok('list').snapshots, [saved])
  write(at(a), now)
  fs.chmodSync(at(a), 0o750)
  write(at('new.md'), 'new')
  const all = ok('diff', saved.id)
  assert.deepEqual(all.summary, { selected: 2, changed: 1, unchanged: 1 })
  assert.equal(all.files[0].diff, '')
  assert.equal(all.files[1].diff, '@@ -2,1 +2,1 @@\n-新值\r\n+旧值\r\n')
  assert.equal(all.files[1].path, a)
  assert.equal(all.files[1].current.sha256, sha(now))
  const one = ok('diff', saved.id, '--', a)
  assert.match(one.preview, idPattern)
  assert.notEqual(one.preview, all.preview)
  assert.equal(one.session, saved.session)
  assert.equal(one.turn, 7)
  write(at(b), 'not selected')
  const old = inode(at(a))
  const restored = ok(...restoreArgs(saved.id, one.preview, a))
  assert.equal(restored.session, saved.session)
  assert.equal(restored.turn, 7)
  assert.deepEqual(restored.restored, [a])
  assert.match(restored.backup, idPattern)
  assert.notEqual(inode(at(a)), old)
  assert.equal(mode(at(a)), 0o750)
  assert.equal(read(at(a)), before)
  assert.equal(read(at(b)), 'not selected')
  assert.equal(read(at('new.md')), 'new')
  const backup = ok('list').snapshots.find((s) => s.id === restored.backup)
  assert.equal(backup.kind, 'backup')
  assert.equal(backup.files.length, 1)
  const undo = ok('diff', backup.id)
  ok(...restoreArgs(backup.id, undo.preview, a))
  assert.equal(read(at(a)), now)
})

test('preview binds the original local basis plus visible file differences and labels', (t) => {
  const { cwd, at, ok, fail } = fixture(t)
  const paths = ['a.md', 'b.md']
  write(at('a.md'), '原文\n')
  write(at('b.md'), '')
  const { id } = ok('save', '--session', 'sample', '--turn', '3', '--', ...paths)
  write(at('a.md'), '改动\r\n')
  const result = ok('diff', id)
  const root = fs.statSync(cwd, { bigint: true })
  const workspace = sha(JSON.stringify([cwd, `${root.dev}:${root.ino}`]))
  const current = paths.map((path) => {
    const s = fs.statSync(at(path), { bigint: true })
    const version = [s.dev, s.ino, s.mode, s.size, s.mtimeNs, s.ctimeNs].join(':')
    return { path, version, mode: mode(at(path)), body: read(at(path)) }
  })
  assert.equal(result.basis, sha(JSON.stringify({ workspace, id, head: null, current })))
  assert.equal(result.preview, receipt(result))
  assert.notEqual(result.preview, result.basis)
  const modified = structuredClone(result)
  modified.files[0].diff = 'different'
  for (const value of [result.basis, receipt(modified), receipt({ ...result, turn: 4 })]) {
    assert.match(fail(...restoreArgs(id, value, ...paths)).error, /Preview mismatch/)
  }
  assert.equal(ok('list').snapshots.length, 1)
  assert.equal(read(at('a.md')), '改动\r\n')
  assert.deepEqual(ok(...restoreArgs(id, receipt(result), ...paths)).restored, ['a.md'])
})

test('diff handles absent final LF and empty files; identical content is not replaced', (t) => {
  const { at, ok } = fixture(t)
  write(at('a.md'), '')
  write(at('b.md'), 'keep')
  const { id } = ok('save', '--', 'a.md', 'b.md')
  write(at('a.md'), 'x')
  const original = inode(at('b.md'))
  const diff = ok('diff', id)
  assert.equal(diff.files[0].diff, '@@ -1,1 +0,0 @@\n-x\n\\ No newline at end of file\n')
  const result = ok(...restoreArgs(id, diff.preview, 'b.md', 'a.md'))
  assert.deepEqual(result.restored, ['a.md'])
  assert.equal(inode(at('b.md')), original)
  assert.equal(read(at('a.md')), '')
})

test('selection, workspace, snapshot and same-byte replacements invalidate confirmation', (t) => {
  const { at, ok, fail, run, home } = fixture(t)
  for (const p of ['a.txt', 'b.txt', 'c.txt']) write(at(p), 'before')
  const { id } = ok('save', '--', 'a.txt', 'b.txt')
  const other = ok('save', '--', 'a.txt', 'b.txt')
  write(at('a.txt'), 'after')
  const { preview } = ok('diff', id)
  fail('restore', id, '--', 'a.txt')
  fail('restore', id, '--expect', preview)
  fail(...restoreArgs(id, preview, 'a.txt'))
  fail(...restoreArgs(other.id, preview, 'a.txt', 'b.txt'))
  fail(...restoreArgs(id, preview, 'a.txt', 'b.txt', 'c.txt'))
  fail('diff', id, '--', 'c.txt')
  const second = join(home, 'other')
  fs.mkdirSync(second, 0o700)
  write(join(second, 'a.txt'), 'after')
  assert.deepEqual(run(['list'], { cwd: second }).snapshots, [])
  run(['diff', id], { cwd: second, failure: true })
  write(at('tmp.txt'), 'after')
  fs.renameSync(at('tmp.txt'), at('a.txt'))
  fail(...restoreArgs(id, preview, 'a.txt', 'b.txt'))
  const latest = ok('diff', id)
  write(at('b.txt'), 'late edit')
  fail(...restoreArgs(id, latest.preview, 'a.txt', 'b.txt'))
  fs.unlinkSync(at('b.txt'))
  fail('diff', id)
  fail(...restoreArgs(id, latest.preview, 'a.txt', 'b.txt'))
  assert.equal(fs.existsSync(at('b.txt')), false)
  assert.equal(read(at('a.txt')), 'after')
  assert.equal(ok('list').snapshots.length, 2)
})

test('reject paths, options, sensitive names and non-text before saving', (t) => {
  const { at, ok, fail } = fixture(t)
  write(at('a.txt'), 'data')
  for (const name of [
    '.env',
    'keys.txt',
    'credential.md',
    'id_rsa.txt',
    'config.js',
    'a.pem',
    '-flag.txt',
    'a\\b.txt',
    'a;echo.txt',
    'a\nb.txt',
    'name .txt',
    'src/.git',
    '.hidden.md',
    'apiKey.txt',
  ]) {
    write(at(name), 'data')
    fail('save', '--', name)
  }
  for (const name of [
    '../work/a.txt',
    './a.txt',
    at('a.txt'),
    'src/../a.txt',
    'src//a.txt',
    'src/.git/x.txt',
  ]) {
    assert.match(fail('save', '--', name).error, /path/)
  }
  for (const args of [
    ['save'],
    ['save', 'a.txt'],
    ['save', '--', 'a.txt', 'a.txt'],
    ['save', '--session', '../bad', '--turn', '1', '--', 'a.txt'],
    ['save', '--session', 'demo', '--', 'a.txt'],
    ['save', '--session', 'demo', '--turn', '0', '--', 'a.txt'],
    ['list', '--', 'a.txt'],
    ['diff', '../outside'],
    ['restore', '../other', '--expect', '0'.repeat(64), '--', 'a.txt'],
  ])
    fail(...args)
  for (const value of [
    Buffer.from([0xff]),
    'A\0B',
    '\x1b[31m',
    'abc\u202e',
    'api_key = not-real',
    'x'.repeat(262145),
  ]) {
    write(at('a.txt'), value)
    const result = fail('save', '--', 'a.txt')
    assert.ok(!result.error.includes('not-real'))
  }
  assert.deepEqual(ok('list').snapshots, [])
})

test('enforce selection and byte limits', (t) => {
  const { at, ok, fail } = fixture(t)
  const names = Array.from({ length: 33 }, (_, i) => `item${i}.txt`)
  for (const name of names) write(at(name), 'x'.repeat(262144))
  assert.equal(ok('save', '--', names[0]).files[0].bytes, 262144)
  assert.match(fail('save', '--', ...names).error, /32/)
  assert.match(fail('save', '--', ...names.slice(0, 17)).error, /large/)
})

test('refuse symlinked or hard-linked targets, parent substitution and directories', (t) => {
  const { at, home, ok, fail } = fixture(t)
  const name = 'src/main.js',
    outside = join(home, 'main.js')
  write(outside, 'outside')
  write(at(name), 'inside')
  const { id } = ok('save', '--', name)
  write(at(name), 'current')
  const { preview } = ok('diff', id)
  function refused() {
    fail('save', '--', name)
    fail('diff', id)
    fail(...restoreArgs(id, preview, name))
    assert.equal(read(outside), 'outside')
  }
  fs.linkSync(at(name), at('other.js'))
  refused()
  fs.unlinkSync(at(name))
  fs.symlinkSync(outside, at(name))
  refused()
  fs.unlinkSync(at(name))
  fs.mkdirSync(at(name), 0o700)
  refused()
  fs.renameSync(at('src'), at('old'))
  fs.symlinkSync(home, at('src'))
  refused()
})

test('private store must not overlap, follow links, expose copies or accept changed bytes', (t) => {
  const { at, home, env, base, copy, store, run, fail, ok } = fixture(t)
  write(at('x.txt'), 'before')
  run(['save', '--', 'x.txt'], { env: { ...env, HOME: at('src') }, failure: true })
  assert.deepEqual(fs.readdirSync(at('src')), [])
  fs.symlinkSync(at('src'), base)
  fail('save', '--', 'x.txt')
  fs.unlinkSync(base)
  const { id } = ok('save', '--', 'x.txt')
  write(at('x.txt'), 'after')
  const { preview } = ok('diff', id)
  const path = copy(id),
    bytes = fs.readFileSync(path)
  fs.chmodSync(store(), 0o755)
  fail('list')
  fs.chmodSync(store(), 0o700)
  fs.chmodSync(path, 0o644)
  fail('diff', id)
  fs.chmodSync(path, 0o600)
  const extra = join(home, 'extra')
  fs.linkSync(path, extra)
  fail('diff', id)
  fs.unlinkSync(path)
  fs.symlinkSync(extra, path)
  fail('diff', id)
  fs.unlinkSync(path)
  write(path, bytes.toString().replace('before', 'forged'))
  assert.deepEqual(ok('list'), { snapshots: [], invalid: [id] })
  fail(...restoreArgs(id, preview, 'x.txt'))
  write(path, bytes)
  const forged = Buffer.from(bytes.toString().replace('x.txt', '../x.txt'))
  write(copy(sha(forged)), forged)
  fail('diff', sha(forged))
  assert.equal(read(at('x.txt')), 'after')
})

test('list keeps a valid protection backup usable alongside damaged or unsafe records', (t) => {
  const { at, copy, ok, fail } = fixture(t)
  write(at('a.md'), 'old')
  const { id } = ok('save', '--', 'a.md')
  write(at('a.md'), 'current')
  const { preview } = ok('diff', id)
  const { backup } = ok(...restoreArgs(id, preview, 'a.md'))
  const record = JSON.parse(read(copy(id)))
  const valid = ok('list').snapshots.find((s) => s.id === backup)
  write(copy(id), 'broken')
  assert.deepEqual(ok('list'), { snapshots: [valid], invalid: [id] })
  const invalid = [id]
  for (const body of [
    '{',
    JSON.stringify({ ...record, files: [null] }),
    JSON.stringify({ ...record, createdAt: 'bad' }),
  ]) {
    invalid.push(sha(body))
    write(copy(sha(body)), body)
  }
  const link = sha('link')
  fs.symlinkSync(copy(backup), copy(link))
  invalid.push(link)
  assert.deepEqual(ok('list'), { snapshots: [valid], invalid: invalid.sort() })
  fail('diff', id)
  const undo = ok('diff', backup)
  ok(...restoreArgs(backup, undo.preview, 'a.md'))
  assert.equal(read(at('a.md')), 'current')
})

test('different staged group prevents chmod and replacement, retaining the backup', (t) => {
  const { at, ok, run } = fixture(t)
  write(at('app.js'), 'old')
  const { id } = ok('save', '--', 'app.js')
  write(at('app.js'), 'now')
  fs.chmodSync(at('app.js'), 0o640)
  const original = inode(at('app.js'))
  const { preview } = ok('diff', id)
  // Simulate a different inherited group without changing any real user or group.
  const result = run(restoreArgs(id, preview, 'app.js'), {
    failure: true,
    inject: `
    const realStat = fs.fstatSync, realChmod = fs.fchmodSync
    const isStaged = (fd) => fs.readlinkSync('/proc/self/fd/' + fd).startsWith(process.cwd() + '/.pending-')
    fs.fstatSync = (fd, options) => {
      const s = realStat(fd, options)
      if (isStaged(fd)) s.gid += options?.bigint ? 1n : 1
      return s
    }
    fs.fchmodSync = (fd, mode) => {
      if (isStaged(fd)) throw new Error('chmod before group check')
      realChmod(fd, mode)
    }`,
  })
  assert.match(result.error, /file group/)
  assert.deepEqual(result.restored, [])
  assert.equal(inode(at('app.js')), original)
  assert.equal(mode(at('app.js')), 0o640)
  assert.equal(read(at('app.js')), 'now')
  assert.equal(ok('diff', result.backup).summary.changed, 0)
  assert.deepEqual(fs.readdirSync(at('.')).sort(), ['app.js', 'src'])
})

test('writer lock and an edit during staging stop restore; backup recovers partial progress', (t) => {
  const { at, store, ok, fail, run } = fixture(t)
  const paths = ['a.txt', 'b.txt']
  for (const p of paths) write(at(p), 'before')
  const { id } = ok('save', '--', ...paths)
  for (const p of paths) write(at(p), 'after')
  const { preview } = ok('diff', id)
  const lock = join(store(), '.writing')
  fs.mkdirSync(lock, 0o700)
  fail(...restoreArgs(id, preview, ...paths))
  fs.rmdirSync(lock)
  // Inject a local editor in a disposable child, not a production test switch.
  const result = run(restoreArgs(id, preview, ...paths), {
    failure: true,
    inject: `
    const sync = fs.fsyncSync
    let staged = 0
    fs.fsyncSync = (fd) => {
      sync(fd)
      if (fs.fstatSync(fd).isFile() && ++staged === 3) fs.writeFileSync('b.txt', 'other writer')
    }`,
  })
  assert.deepEqual(result.restored, ['a.txt'])
  assert.match(result.backup, idPattern)
  assert.equal(read(at('a.txt')), 'before')
  assert.equal(read(at('b.txt')), 'other writer')
  assert.equal(fs.existsSync(lock), false)
  assert.deepEqual(fs.readdirSync(at('.')).sort(), ['a.txt', 'b.txt', 'src'])
  const undo = ok('diff', result.backup, '--', 'a.txt')
  ok(...restoreArgs(result.backup, undo.preview, 'a.txt'))
  assert.equal(read(at('a.txt')), 'after')
  assert.equal(read(at('b.txt')), 'other writer')
})

test('fail closed on backup failure, staged changes and post-rename sync errors', (t) => {
  const { at, ok, run } = fixture(t)
  write(at('x.txt'), 'old')
  const { id } = ok('save', '--', 'x.txt')
  write(at('x.txt'), 'new')
  const { preview } = ok('diff', id)
  const args = restoreArgs(id, preview, 'x.txt')
  const failed = run(args, {
    failure: true,
    inject: `
    fs.fsyncSync = () => { throw Object.assign(new Error(), { code: 'ENOSPC' }) }`,
  })
  assert.match(failed.error, /ENOSPC/)
  assert.equal(failed.backup, undefined)
  assert.equal(read(at('x.txt')), 'new')
  assert.equal(ok('list').snapshots.length, 1)
  const tampered = run(args, {
    failure: true,
    inject: `
    const sync = fs.fsyncSync
    fs.fsyncSync = (fd) => {
      sync(fd)
      const pending = fs.readdirSync('.').find((p) => p.startsWith('.pending-'))
      if (pending) fs.writeFileSync(pending, 'bad')
    }`,
  })
  assert.deepEqual(tampered.restored, [])
  assert.equal(read(at('x.txt')), 'new')
  const uncertain = run(args, {
    failure: true,
    inject: `
    const sync = fs.fsyncSync
    fs.fsyncSync = (fd) => {
      if (fs.fstatSync(fd).isDirectory() && fs.readFileSync('x.txt', 'utf8') === 'old') {
        throw Object.assign(new Error(), { code: 'EIO' })
      }
      sync(fd)
    }`,
  })
  assert.match(uncertain.error, /EIO/)
  assert.deepEqual(uncertain.restored, ['x.txt'])
  assert.match(uncertain.backup, idPattern)
  assert.equal(read(at('x.txt')), 'old')
  assert.equal(ok('diff', uncertain.backup).files[0].saved.sha256, sha('new'))
})

test('Git records HEAD but saves working bytes without staging, switching or discarding edits', (t) => {
  const { at, git, ok, fail, run } = fixture(t)
  git('init', '-q', '-b', 'fixture')
  write(at('file.txt'), 'committed')
  assert.equal(ok('save', '--', 'file.txt').head, null)
  git('add', '--', 'file.txt')
  const commit = () =>
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      '-c',
      'core.hooksPath=/dev/null',
      'commit',
      '-qm',
      'fixture',
    )
  commit()
  write(at('file.txt'), 'staged')
  git('add', '--', 'file.txt')
  write(at('file.txt'), 'unstaged')
  const saved = ok('save', '--', 'file.txt')
  assert.equal(saved.head, git('rev-parse', 'HEAD'))
  assert.equal(saved.files[0].sha256, sha('unstaged'))
  write(at('file.txt'), 'edited')
  const stale = ok('diff', saved.id)
  commit()
  fail(...restoreArgs(saved.id, stale.preview, 'file.txt'))
  const head = git('rev-parse', 'HEAD')
  const index = fs.readFileSync(at('.git/index'))
  const live = ok('diff', saved.id)
  assert.equal(live.head, saved.head)
  assert.notEqual(live.basis, stale.basis)
  assert.equal(live.preview, receipt(live))
  ok(...restoreArgs(saved.id, live.preview, 'file.txt'))
  assert.equal(read(at('file.txt')), 'unstaged')
  assert.deepEqual(fs.readFileSync(at('.git/index')), index)
  assert.equal(git('rev-parse', 'HEAD'), head)
  assert.equal(git('symbolic-ref', 'HEAD'), 'refs/heads/fixture')
  write(at('src/nested.md'), 'nested')
  run(['save', '--', 'nested.md'], { cwd: at('src'), failure: true })
})
