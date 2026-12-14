#!/usr/bin/env node
// Foreground, opt-in, bounded snapshots. No daemon or network listener.
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'
import { realpathSync, statSync } from 'node:fs'

const cli = fileURLToPath(new URL('./snapshots.mjs', import.meta.url))
function call(args) {
  const out = spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8',
    timeout: 25000,
    maxBuffer: 32 * 1024 * 1024,
  })
  if (out.status !== 0 || out.signal || out.error) throw Error('snapshot refused')
  return JSON.parse(out.stdout)
}
async function main() {
  const args = process.argv.slice(2)
  if (args[0] === '--help') {
    console.log(
      'dsh-time-watch [--interval SECONDS] [--max COUNT] [--session ID --turn N] -- file1 [file2 ...]',
    )
    return
  }
  let interval = 30,
    max = 20
  while (args[0] === '--interval' || args[0] === '--max') {
    const [name, value] = args.splice(0, 2)
    if (!/^\d+$/.test(value)) throw Error('bad options')
    if (name === '--max') max = Number(value)
    else interval = Number(value)
  }
  if (interval < 1 || interval > 3600 || max < 1 || max > 20) throw Error('bad limits')
  const path = realpathSync('.'),
    st = statSync(path)
  const pin = () => {
    const now = statSync('.')
    if (path !== realpathSync('.') || now.dev !== st.dev || now.ino !== st.ino)
      throw Error('workspace changed')
  }
  const stop = new AbortController()
  process.once('SIGINT', () => stop.abort())
  process.once('SIGTERM', () => stop.abort())
  let count = 0,
    latest
  while (!stop.signal.aborted && count < max) {
    pin()
    if (!latest || call(['diff', latest.id]).summary.changed) {
      latest = call(['save', ...args])
      count++
      console.log(JSON.stringify(latest))
    }
    if (count < max)
      await wait(interval * 1000, null, { signal: stop.signal }).catch((e) => {
        if (!stop.signal.aborted) throw e
      })
  }
}
main().catch(() => {
  console.error('Stopped: check options, workspace, snapshot permissions or selected files.')
  process.exitCode = 1
})
