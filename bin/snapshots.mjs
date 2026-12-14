#!/usr/bin/env node
// SPDX-License-Identifier: MIT
import { isUtf8 } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs, { constants as flags } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'

const usage = `dsh-time-snapshot save [--session ID --turn N] -- PATH...
dsh-time-snapshot list
dsh-time-snapshot diff ID [-- PATH...]
dsh-time-snapshot restore ID --expect SHA256 -- PATH...`
const hex = /^[a-f0-9]{64}$/
const sessionId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const extension =
  /\.(txt|md|rst|csv|js|mjs|cjs|jsx|ts|mts|cts|tsx|css|scss|html|vue|svelte|py|rb|go|rs|java|c|h|cpp|hpp|sh|sql)$/i
const restricted =
  /credential|secr|toke|passw|passphrase|private|cookie|auth|keystore|keyring|api[._-]?key|(^|[._-])(env|config|keys?|id_rsa|id_ed25519|certs?|pem|ssh|npmrc|node_modules|vendor|dist|backup|vault|sessions?|history|pwd|jwt|kubeconfig)([._-]|$)/i
const maxBytes = 256 * 1024
const maxTotal = 4 * 1024 * 1024
const hash = (data) => createHash('sha256').update(data).digest('hex')
const encode = (value) => Buffer.from(JSON.stringify(value))
const fdPath = (fd) => `/proc/self/fd/${fd}`
const statOptions = { bigint: true }
const stat = (path) => fs.lstatSync(path, statOptions)
const identity = (s) => `${s.dev}:${s.ino}`
const stamp = (s) => `${identity(s)}:${s.mode}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`
const owned = (s) => s.uid === BigInt(process.getuid())
const changed = 'File or directory changed; review a new diff'
const invalid = 'Invalid or modified snapshot'
const recovery = {}

class Refusal extends Error {}
function check(ok, message) {
  if (!ok) throw new Refusal(message)
}

function selection(paths) {
  check(paths.length >= 1 && paths.length <= 32, 'Select 1 to 32 files after --')
  check(new Set(paths).size === paths.length, 'Duplicate selection')
  for (const path of paths) {
    check(
      typeof path === 'string' && path.length <= 512 && extension.test(path),
      'Unsupported path',
    )
    const parts = path.split('/')
    check(
      parts.length <= 32 &&
        parts.every(
          (p) =>
            /^[a-z0-9_][a-z0-9_.-]{0,127}$/i.test(p) &&
            !p.includes('..') &&
            !p.endsWith('.') &&
            !restricted.test(p),
        ),
      'Unsafe or restricted path',
    )
  }
  return paths.sort()
}

function parse([command, ...args]) {
  if (command === 'list' && !args.length) return { command }
  const divider = args.indexOf('--')
  const opts = divider < 0 ? args : args.slice(0, divider)
  const paths = divider < 0 ? null : selection(args.slice(divider + 1))
  if (command === 'save' && paths) {
    if (!opts.length) return { command, paths, session: null, turn: null }
    const [a, session, b, turn] = opts
    check(
      opts.length === 4 &&
        a === '--session' &&
        b === '--turn' &&
        sessionId.test(session) &&
        /^[1-9]\d*$/.test(turn) &&
        Number.isSafeInteger(Number(turn)),
      usage,
    )
    return { command, paths, session, turn: Number(turn) }
  }
  const [id, flag, expect] = opts
  check(hex.test(id), usage)
  if (command === 'diff' && opts.length === 1) return { command, id, paths }
  check(
    command === 'restore' && paths && opts.length === 3 && flag === '--expect' && hex.test(expect),
    usage,
  )
  return { command, id, paths, expect }
}

function validateText(bytes) {
  check(bytes.length <= maxBytes && isUtf8(bytes), 'Expected small UTF-8 text')
  const body = bytes.toString()
  check(
    !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(body),
    'Unsafe text',
  )
  check(
    !/-----[A-Z ]*PRIVATE KEY-----|(?:(?:passw|secr|toke|credential)\w{0,64}|passphrase|api[_-]?key|authorization)["'\s]*[:=]|bearer\s+\S+|(?:gh[pousr]_|github_pat_|sk-|AKIA)[A-Za-z0-9_-]{16,}/i.test(
      body,
    ),
    'Potentially sensitive content',
  )
  return body
}

// Pin each component separately; a swapped ancestor cannot redirect a later open or rename.
function directory(path, secure = false) {
  const fd = fs.openSync(path, flags.O_RDONLY | flags.O_DIRECTORY | flags.O_NOFOLLOW)
  try {
    const s = fs.fstatSync(fd, statOptions)
    check(
      owned(s) && (secure ? (s.mode & 0o7777n) === 0o700n : !(s.mode & 0o022n)),
      'Unsafe directory owner or mode',
    )
    return fd
  } catch (error) {
    fs.closeSync(fd)
    throw error
  }
}

function inDirectory(path, secure, fn) {
  const fd = directory(path, secure)
  try {
    return fn(fd)
  } finally {
    fs.closeSync(fd)
  }
}

function withTarget(root, path, fn) {
  const parts = path.split('/')
  const name = parts.pop()
  function enter(parent, index) {
    if (index < parts.length) {
      return inDirectory(join(fdPath(parent), parts[index]), false, (fd) => enter(fd, index + 1))
    }
    const dir = fdPath(parent)
    const verify = () =>
      check(fs.realpathSync.native(dir) === dirname(join(root.path, path)), changed)
    verify()
    return fn({ parent, dir, target: join(dir, name), verify })
  }
  return enter(root.fd, 0)
}

function regular(s, secure) {
  check(s.isFile() && owned(s) && s.nlink === 1n, 'Expected an owned, unlinked regular file')
  check(secure ? (s.mode & 0o7777n) === 0o600n : !(s.mode & 0o7022n), 'Unsafe file permissions')
}

function readFile(target, secure = false) {
  const before = stat(target)
  regular(before, secure)
  check(before.size <= BigInt(secure ? maxTotal * 2 + 65536 : maxBytes), 'File too large')
  const fd = fs.openSync(target, flags.O_RDONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK)
  try {
    const version = stamp(before)
    check(stamp(fs.fstatSync(fd, statOptions)) === version, changed)
    const bytes = Buffer.alloc(Number(before.size))
    let offset = 0
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset)
      check(count > 0, changed)
      offset += count
    }
    check(
      stamp(fs.fstatSync(fd, statOptions)) === version && stamp(stat(target)) === version,
      changed,
    )
    return { bytes, version, mode: Number(before.mode & 0o777n), gid: before.gid }
  } finally {
    fs.closeSync(fd)
  }
}

function capture(root, paths) {
  let total = 0
  return paths.map((path) =>
    withTarget(root, path, ({ target, verify }) => {
      const { bytes, version, mode, gid } = readFile(target)
      verify()
      total += bytes.length
      check(total <= maxTotal, 'Selection too large')
      return { path, version, mode, gid, body: validateText(bytes) }
    }),
  )
}

function optionalStat(path) {
  try {
    return stat(path)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

function gitHead(root) {
  for (let path = root.path; ; path = dirname(path)) {
    const marker = optionalStat(join(path, '.git'))
    if (marker) {
      check(
        path === root.path && (marker.isDirectory() || marker.isFile()),
        'Run at the Git working tree root',
      )
      break
    }
    if (dirname(path) === path) return null
  }
  const query = (...args) =>
    spawnSync('git', ['--no-optional-locks', 'rev-parse', ...args], {
      cwd: root.path,
      encoding: 'utf8',
      timeout: 5000,
      maxBuffer: 8192,
      env: {
        PATH: '/usr/bin:/bin',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_NO_LAZY_FETCH: '1',
        GIT_TERMINAL_PROMPT: '0',
      },
    })
  const top = query('--show-toplevel')
  check(top.status === 0 && top.stdout === `${root.path}\n`, 'Cannot verify Git root')
  const head = query('--verify', '--quiet', 'HEAD')
  if (head.status === 1 && !head.stdout) return null
  check(
    head.status === 0 && /^(?:[a-f0-9]{40}|[a-f0-9]{64})\n$/.test(head.stdout),
    'Cannot resolve Git HEAD',
  )
  return head.stdout.trim()
}

// Incomplete writes use fresh names, never the final name or the selected file.
function publish(parent, target, bytes, { mode, gid }, preflight, afterRename) {
  const tmp = join(fdPath(parent), `.pending-${randomUUID()}`)
  const fd = fs.openSync(tmp, 'wx', 0o600)
  function verifyGroup() {
    const staged = fs.fstatSync(fd, statOptions)
    check(gid === undefined || staged.gid === gid, 'Replacement would change the file group')
    return stamp(staged)
  }
  let committed = false
  try {
    fs.writeFileSync(fd, bytes)
    // Check before enabling any group access, not just before the rename.
    verifyGroup()
    fs.fchmodSync(fd, mode)
    fs.fsyncSync(fd)
    const written = verifyGroup()
    check(readFile(tmp, mode === 0o600).bytes.equals(bytes), changed)
    preflight()
    check(verifyGroup() === written && stamp(stat(tmp)) === written, changed)
    fs.renameSync(tmp, target)
    committed = true
    afterRename?.()
    fs.fsyncSync(parent)
  } finally {
    const original = identity(fs.fstatSync(fd, statOptions))
    fs.closeSync(fd)
    if (!committed && identity(optionalStat(tmp) ?? {}) === original) fs.unlinkSync(tmp)
  }
}

function describe(body) {
  return { bytes: Buffer.byteLength(body), sha256: hash(body) }
}

function info({ id, createdAt, head, session, turn, kind }) {
  return { id, createdAt, head, session, turn, kind }
}

function summary(snapshot) {
  return {
    ...info(snapshot),
    files: snapshot.files.map(({ path, body }) => ({ path, ...describe(body) })),
  }
}

function save(root, store, kind, { session, turn }, head, files) {
  const snapshot = {
    format: 1,
    workspace: root.key,
    nonce: randomUUID(),
    createdAt: new Date().toISOString(),
    kind,
    session,
    turn,
    head,
    files: files.map(({ path, body }) => ({ path, body })),
  }
  const bytes = encode(snapshot)
  const id = hash(bytes)
  const target = join(fdPath(store), `${id}.json`)
  publish(store, target, bytes, { mode: 0o600 }, () => {
    check(fs.realpathSync.native(fdPath(store)) === root.storePath, changed)
    check(!optionalStat(target), 'Snapshot collision')
    check(gitHead(root) === head, changed)
    for (const file of files) verifyCurrent(root, file)
  })
  return summary({ id, ...snapshot })
}

function verifiedBytes(root, store, id) {
  check(fs.realpathSync.native(fdPath(store)) === root.storePath, changed)
  const { bytes } = readFile(join(fdPath(store), `${id}.json`), true)
  check(hash(bytes) === id && isUtf8(bytes), invalid)
  return bytes
}

function load(root, store, id) {
  const s = JSON.parse(verifiedBytes(root, store, id).toString())
  check(
    s?.format === 1 &&
      s.workspace === root.key &&
      typeof s.createdAt === 'string' &&
      Number.isFinite(Date.parse(s.createdAt)) &&
      new Date(s.createdAt).toISOString() === s.createdAt &&
      ['save', 'backup'].includes(s.kind) &&
      (s.head === null ||
        (typeof s.head === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(s.head))) &&
      ((s.session === null && s.turn === null) ||
        (typeof s.session === 'string' &&
          sessionId.test(s.session) &&
          Number.isSafeInteger(s.turn) &&
          s.turn > 0)) &&
      Array.isArray(s.files),
    invalid,
  )
  const paths = selection(s.files.map((file) => file?.path))
  let total = 0
  for (const [i, file] of s.files.entries()) {
    check(
      file.path === paths[i] && typeof file.body === 'string' && file.body.isWellFormed(),
      invalid,
    )
    const bytes = Buffer.from(file.body)
    total += bytes.length
    check(total <= maxTotal, invalid)
    validateText(bytes)
  }
  return { ...s, id }
}

// A single replacement hunk: trim only identical prefix/suffix lines, keeping line endings.
function contentDiff(current, saved) {
  if (current === saved) return ''
  const lines = (text) => text.match(/[^\n]*\n|[^\n]+$/g) ?? []
  const a = lines(current),
    b = lines(saved)
  let start = 0,
    endA = a.length,
    endB = b.length
  while (start < endA && start < endB && a[start] === b[start]) start++
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }
  const range = (end) => `${end === start ? start : start + 1},${end - start}`
  const block = (prefix, rows, end) =>
    rows
      .slice(start, end)
      .map(
        (line) => prefix + line + (line.endsWith('\n') ? '' : '\n\\ No newline at end of file\n'),
      )
      .join('')
  return `@@ -${range(endA)} +${range(endB)} @@\n` + block('-', a, endA) + block('+', b, endB)
}

function verifyCurrent(root, file) {
  withTarget(root, file.path, ({ target, verify }) => {
    const current = readFile(target)
    verify()
    check(
      current.version === file.version &&
        current.gid === file.gid &&
        current.bytes.equals(Buffer.from(file.body)),
      changed,
    )
  })
}

function compare(root, store, opts) {
  const snapshot = load(root, store, opts.id)
  const index = new Map(snapshot.files.map((file) => [file.path, file.body]))
  const paths = opts.paths ?? [...index.keys()]
  check(
    paths.every((path) => index.has(path)),
    'Not in snapshot',
  )
  const head = gitHead(root)
  const current = capture(root, paths)
  // Keep the original local-state digest stable; only the outer digest is an approval.
  const basis = hash(
    encode({
      workspace: root.key,
      id: opts.id,
      head,
      current: current.map(({ path, version, mode, body }) => ({ path, version, mode, body })),
    }),
  )
  const files = current.map(({ path, body }) => {
    const saved = index.get(path)
    return {
      path,
      changed: body !== saved,
      current: describe(body),
      saved: describe(saved),
      diff: contentDiff(body, saved),
    }
  })
  const preview = hash(
    encode([
      basis,
      snapshot.id,
      snapshot.session,
      snapshot.turn,
      snapshot.head,
      files.map((f) => [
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
  const changes = current.filter((_, i) => files[i].changed)
  if (opts.command === 'diff') {
    return {
      ...info(snapshot),
      basis,
      preview,
      files,
      summary: {
        selected: files.length,
        changed: changes.length,
        unchanged: files.length - changes.length,
      },
    }
  }
  check(opts.expect === preview, 'Preview mismatch; review a new diff for exactly this selection')
  recovery.backup = save(root, store, 'backup', snapshot, head, current).id
  recovery.restored = []
  load(root, store, recovery.backup)
  for (const file of changes) {
    withTarget(root, file.path, ({ parent, target, verify }) => {
      publish(
        parent,
        target,
        Buffer.from(index.get(file.path)),
        file,
        () => {
          check(gitHead(root) === head, changed)
          verifiedBytes(root, store, snapshot.id)
          verifiedBytes(root, store, recovery.backup)
          verifyCurrent(root, file)
          verify()
        },
        () => recovery.restored.push(file.path),
      )
    })
  }
  return { ...info(snapshot), ...recovery }
}

function run(root, store, opts) {
  if (opts.command === 'list') {
    const snapshots = [],
      invalid = []
    for (const name of fs.readdirSync(fdPath(store))) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue
      const id = name.slice(0, -5)
      try {
        snapshots.push(summary(load(root, store, id)))
      } catch (error) {
        // Isolate bad entries, not store-level failures or resource exhaustion.
        if (
          !(
            error instanceof Refusal ||
            error instanceof SyntaxError ||
            ['ENOENT', 'EACCES', 'EPERM', 'ELOOP'].includes(error.code)
          )
        )
          throw error
        invalid.push(id)
      }
    }
    check(fs.realpathSync.native(fdPath(store)) === root.storePath, changed)
    snapshots.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    return invalid.length ? { snapshots, invalid: invalid.sort() } : { snapshots }
  }
  if (opts.command === 'diff') return compare(root, store, opts)
  const lock = join(fdPath(store), '.writing')
  check(!optionalStat(lock), 'Store busy; check for a running writer')
  fs.mkdirSync(lock, 0o700)
  try {
    if (opts.command === 'save')
      return save(root, store, 'save', opts, gitHead(root), capture(root, opts.paths))
    return compare(root, store, opts)
  } finally {
    fs.rmdirSync(lock)
  }
}

function main(opts) {
  check(
    process.platform === 'linux' && process.getuid && flags.O_NOFOLLOW,
    'Requires Linux with procfs',
  )
  process.umask(0o077)
  const path = fs.realpathSync.native(process.cwd())
  const home = process.env.HOME
  check(
    home && isAbsolute(home) && fs.realpathSync.native(home) === resolve(home),
    'Use a canonical HOME',
  )
  const base = join(home, '.dsh-time-snapshot')
  const nested = (a, b) => a === b || a.startsWith(join(b, '/'))
  check(!nested(path, base) && !nested(base, path), 'Store must be outside the workspace')
  return inDirectory(path, false, (fd) => {
    const key = hash(encode([path, identity(fs.fstatSync(fd, statOptions))]))
    const root = { path, fd, key, storePath: join(base, key) }
    function descend(parent, name, fn) {
      const target = join(fdPath(parent), name)
      if (!optionalStat(target)) {
        if (opts.command === 'list') return { snapshots: [] }
        check(opts.command === 'save', 'No snapshots for this workspace')
        fs.mkdirSync(target, 0o700)
        fs.fsyncSync(parent)
      }
      return inDirectory(target, true, fn)
    }
    return inDirectory(home, false, (homeFd) =>
      descend(homeFd, '.dsh-time-snapshot', (baseFd) =>
        descend(baseFd, key, (store) => run(root, store, opts)),
      ),
    )
  })
}

try {
  const args = process.argv.slice(2)
  if (args.length === 1 && args[0] === '--help') console.log(usage)
  else console.log(JSON.stringify(main(parse(args))))
} catch (error) {
  const message =
    error instanceof Refusal
      ? error.message
      : `Snapshot operation failed (${error.code ?? 'invalid input'})`
  console.error(JSON.stringify({ error: message, ...recovery }))
  process.exitCode = 1
}
