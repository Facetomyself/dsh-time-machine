import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { resolve, join, dirname } from 'node:path'
import { createInterface } from 'node:readline'
const cmd = resolve('bin/watch.mjs')

test('watch refuses unsafe options before access', () => {
  for (const args of [
    ['--max', '21'],
    ['--interval', '0'],
    ['--interval', '-1'],
  ]) {
    const run = spawnSync(process.execPath, [cmd, ...args, '--', 'demo.txt'])
    assert.equal(run.status, 1)
  }
})
test('foreground watch emits an initial snapshot and a changed version then exits', async (t) => {
  const parent = fs.realpathSync(tmpdir())
  const root = fs.mkdtempSync(join(parent, 'tm-watch-')),
    original = fs.lstatSync(root)
  const cwd = join(root, 'project')
  fs.mkdirSync(cwd, 0o700)
  const item = join(cwd, 'a.txt')
  fs.writeFileSync(item, 'before', { mode: 0o600 })
  const p = spawn(
    process.execPath,
    [cmd, '--interval', '1', '--max', '2', '--session', 'example', '--turn', '1', '--', 'a.txt'],
    { cwd, env: { HOME: root, PATH: process.env.PATH }, timeout: 18000 },
  )
  t.after(() => {
    const st = fs.lstatSync(root)
    assert.equal(fs.realpathSync(root), root)
    assert.equal(dirname(root), parent)
    assert.equal(st.ino, original.ino)
    assert.equal(st.dev, original.dev)
    assert(root.startsWith(join(parent, 'tm-watch-')))
    fs.rmSync(root, { recursive: true })
  })
  const exit = once(p, 'close')
  const rows = []
  for await (const line of createInterface({ input: p.stdout })) {
    rows.push(JSON.parse(line))
    if (rows.length === 1) fs.writeFileSync(item, 'changed')
  }
  assert.equal((await exit)[0], 0)
  assert.equal(rows.length, 2)
  assert.equal(rows[1].session, 'example')
  assert.notEqual(rows[0].files[0].sha256, rows[1].files[0].sha256)
})
