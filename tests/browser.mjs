// Exercise the real Web host on loopback with a fresh home and synthetic data.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile, lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname, basename, resolve } from 'node:path'
import { chromium } from 'playwright-core'
import { loadHost, withStore, appendTurn, persist } from './support.mjs'

const exe = process.env.CHROMIUM_BIN
assert(exe, 'Set CHROMIUM_BIN to a sandbox-enabled Chromium launcher')
process.umask(0o077)
const parent = await realpath(tmpdir()),
  temp = await mkdtemp(join(parent, 'dsh-tm-')),
  initial = await lstat(temp)
const profile = join(temp, 'profiles', 'tmtest'),
  cwd = join(temp, 'Example'),
  name = 'dsh-time-machine'
const source = 'session-tm-demo'
let server, browser, page, closed
const redact = (v) =>
  String(v)
    .replace(/https?:\/\/[^\s]+/g, '[url]')
    .slice(0, 400)
async function stop() {
  if (!server) return
  if (server.exitCode === null && server.signalCode === null) server.kill('SIGTERM')
  await closed
  server = null
}
async function boot() {
  const env = {
    HOME: temp,
    DSH_HOME: temp,
    PATH: process.env.PATH,
    LANG: 'C.UTF-8',
    NO_COLOR: '1',
    TM_OFFLINE: 'fixture',
  }
  server = spawn(
    process.env.DSH_BIN || 'dsh',
    ['tmtest', '--host', '127.0.0.1', '--port', '0', '--no-open'],
    { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  closed = once(server, 'close')
  return new Promise((yes, no) => {
    let output = '',
      ready = false
    const timer = setTimeout(() => no(Error('No loopback address')), 35000)
    const read = (b) => {
      output = (output + b.toString()).slice(-4096)
      const m = output.match(/http:\/\/127\.0\.0\.1:\d+\/\?[^\s]+/)
      if (m && !ready) {
        ready = true
        clearTimeout(timer)
        yes(m[0])
      }
      // Never forward raw host output to a test log.
    }
    server.stdout.on('data', read)
    server.stderr.on('data', read)
    closed.then(() => {
      clearTimeout(timer)
      if (!ready) no(Error('Web did not start'))
    }, no)
  })
}
async function open() {
  const url = await boot()
  page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1366, height: 850 } })
  page.setDefaultTimeout(10000)
  page.on('pageerror', (e) => console.log('render:', redact(e.message)))
  page.on('console', (m) => {
    if (m.type() === 'error') console.log('console:', redact(m.text()))
  })
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === new URL(url).origin
      ? route.continue()
      : route.abort(),
  )
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  await page
    .getByText('继续', { exact: true })
    .first()
    .click({ timeout: 6500 })
    .catch(() => {})
  const item = page.getByText(/^(?:Time Machine demo|未命名|Untitled)$/).first()
  await item.click()
  await page.getByText('时光机', { exact: true }).first().click()
  await page.locator('.tm-view nav button').first().waitFor()
}
try {
  const host = await loadHost(temp)
  assert.equal(host.version, '0.2.2-rc.1')
  await mkdir(join(profile, 'node_modules'), { recursive: true })
  await mkdir(cwd)
  await symlink(resolve('.'), join(profile, 'node_modules', name), 'dir')
  const meta = {
    name: 'dsh-profile-tmtest',
    private: true,
    dependencies: { [name]: `link:${resolve('.')}` },
    dsh: {
      profile: {
        bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', name],
        patchReload: 'startup',
      },
    },
  }
  await writeFile(join(profile, 'package.json'), JSON.stringify(meta))
  await writeFile(
    join(profile, 'cordis.patch.yml'),
    `
- id: llm-pi-ai
  name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      offline:
        displayName: Fixture
        apiKeyEnv: TM_OFFLINE
        api: openai-completions
        baseURL: http://127.0.0.1:1/v1
        models: [{id: fixture, name: Fixture, contextWindow: 100000, input: [text]}]
- id: agent-default-model
  name: '@deepseek-ai/dsh-agent-default-model'
  config: {provider: offline, model: fixture}
`,
  )
  await writeFile(join(profile, 'cordis.yml'), '[]\n')
  const root = join(temp, 'sessions'),
    { Session, SESSION_FORMAT_VERSION } = host.session
  const original = Session.create(source, undefined, {
    id: source,
    version: SESSION_FORMAT_VERSION,
    cwd,
    createdAt: Date.now(),
    isSeeded: false,
    delegationDepth: 0,
    agentPreset: 'standard',
  })
  const title = original.append('session/title', {
    title: 'Time Machine demo',
    source: { kind: 'user' },
    messageSeqs: [],
  })
  const events = [title, ...appendTurn(original, host.llm, 1), ...appendTurn(original, host.llm, 2)]
  await withStore(host, root, (db) => persist(db, original, events))
  browser = await chromium.launch({ executablePath: exe, headless: true, chromiumSandbox: true })
  await open()
  const panel = page.locator('.tm-view')
  assert.equal(await panel.locator('nav button').count(), 2)
  const filter = panel.getByRole('searchbox')
  await filter.fill('no_such_question')
  await panel.getByText('清空搜索', { exact: true }).click()
  await panel.getByText('第 1 轮', { exact: true }).click()
  if (process.env.TM_SCREENSHOT === '1') await panel.screenshot({ path: 'assets/timeline.png' })
  await panel.getByText('从此处创建分支', { exact: true }).click()
  await panel.getByText('取消', { exact: true }).click()
  await page.setViewportSize({ width: 412, height: 820 })
  assert(await panel.evaluate((e) => e.scrollWidth <= e.clientWidth + 1))
  await page.setViewportSize({ width: 1366, height: 850 })
  await panel.getByText('从此处创建分支', { exact: true }).click()
  await panel.getByText('确认创建', { exact: true }).click()
  await panel.getByText('已核对分支历史与工作区', { exact: true }).waitFor()
  const child = await panel.locator('code').textContent()
  assert(child && child !== source)
  console.log('verified branch')
  await panel.getByText('归档原会话…', { exact: true }).click()
  await panel.getByText('确认归档', { exact: true }).click()
  await page.waitForFunction(
    () =>
      !document.querySelector('.tm-view') ||
      document.querySelector('.tm-view').innerText.includes('原会话已归档'),
  )
  if (await panel.getByText('打开分支', { exact: true }).isVisible())
    await panel.getByText('打开分支', { exact: true }).click()
  await page.close()
  await stop()
  const state = JSON.parse(await readFile(join(temp, 'storages', 'workspace.json'), 'utf8'))
  assert(
    state.global.archivedSessionIds.includes(source) &&
      !state.global.archivedSessionIds.includes(child),
  )
  assert(
    Object.values(state.tables.workspaces).some(
      (w) => w.path === cwd && [source, child].every((id) => w.sessionIds.includes(id)),
    ),
  )
  console.log('verified archive; reopening')
  await open()
  assert.equal(await page.locator('.tm-view nav button').count(), 1)
  assert.equal(await page.locator('.tm-view .tm-snippet').textContent(), 'Question 1')
  assert((await page.locator('.tm-view header').innerText()).includes('Example'))
  await browser.close()
  browser = null
  await stop()
  await withStore(host, root, async (db) => {
    const all = await db.list()
    assert(all.some((x) => x.header.id === child))
    for (const [id, n] of [
      [source, 2],
      [child, 1],
    ]) {
      const h = await db.open(id, 'read')
      try {
        const rows = (await h.read()).events
        assert.equal(rows.filter((e) => e.type === 'turn/end').length, n)
        assert.equal(rows.filter((e) => e.type === 'user/message').length, n)
      } finally {
        await h.close()
      }
    }
  })
  console.log(
    'PASS: real DSH tab, two turns, cancel, narrow layout, fork, group, archive, restart and cold read',
  )
} catch (e) {
  console.error(redact(e.message))
  if (page && !page.isClosed())
    console.error(
      'Fixture UI:',
      redact(
        await page
          .locator('body')
          .innerText()
          .catch(() => ''),
      ),
    )
  process.exitCode = 1
} finally {
  await browser?.close()
  await stop()
  const target = await realpath(temp),
    stat = await lstat(target)
  assert(
    target === temp &&
      dirname(target) === parent &&
      basename(target).startsWith('dsh-tm-') &&
      stat.ino === initial.ino &&
      stat.dev === initial.dev &&
      stat.isDirectory(),
  )
  await rm(target, { recursive: true })
}
