// Exercise the real Web host on loopback with a fresh home and synthetic data.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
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
async function open(inline = false) {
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
  const item = page.getByText(/^(?:Time Machine demo|Branch demo|未命名|Untitled)$/).first()
  await item.click()
  if (inline) return
  await page.getByText('时光机', { exact: true }).first().click()
  await page.locator('.tm-view nav button').first().waitFor()
}
try {
  const host = await loadHost(temp)
  assert.equal(host.version, '0.2.2-rc.1')
  await mkdir(join(profile, 'node_modules'), { recursive: true })
  await mkdir(cwd)
  const archive = process.env.TM_PACKAGE && resolve(process.env.TM_PACKAGE)
  const installed = join(profile, 'node_modules', name)
  if (!archive) await symlink(resolve('.'), installed, 'dir')
  const meta = {
    name: 'dsh-profile-tmtest',
    private: true,
    dependencies: { [name]: archive ? `file:${archive}` : `link:${resolve('.')}` },
    dsh: {
      profile: {
        bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', name],
        patchReload: 'startup',
      },
    },
  }
  await writeFile(join(profile, 'package.json'), JSON.stringify(meta))
  if (archive) {
    execFileSync(
      'npm',
      [
        'install',
        '--offline',
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--no-update-notifier',
        '--cache',
        join(temp, 'npm-cache'),
      ],
      { cwd: profile, env: { HOME: temp, PATH: process.env.PATH }, stdio: 'pipe' },
    )
    assert(!(await lstat(installed)).isSymbolicLink())
    for (const file of ['lib/client.js', 'bin/snapshots.mjs', 'bin/watch.mjs', 'bin/audit.mjs'])
      assert((await readFile(join(installed, file))).equals(await readFile(resolve(file))))
    execFileSync(process.execPath, [join(installed, 'bin/watch.mjs'), '--help'], {
      cwd,
      env: { HOME: temp, PATH: process.env.PATH },
    })
    console.log('Verified offline package installation')
  }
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
  const secondFile = process.env.TM_SECOND_FILE === '1'
  const firstFile = process.env.TM_FIRST_FILE === '1'
  const scenario = process.env.TM_STOPPED
  const attachments = []
  const expectedUploads = []
  if (firstFile || secondFile) {
    const zip = execFileSync('python3', [
      '-c',
      `import io,zipfile,sys
b=io.BytesIO()
with zipfile.ZipFile(b,'w') as z:z.writestr('notes.txt','example')
sys.stdout.buffer.write(b.getvalue())`,
    ])
    const pixel = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    )
    for (const [name, data, image] of [
      ['sample.zip', zip, false],
      ['pixel.png', pixel, true],
      ['sample.zip', Buffer.concat([zip, Buffer.from('extra')]), false],
    ]) {
      const sha = createHash('sha256').update(data).digest('hex')
      const ref = {
        attachmentId: `sha256:${sha}`,
        bytes: data.length,
        name,
        ...(image ? { width: 1, height: 1, mediaType: 'image/png' } : {}),
      }
      const path = join(
        temp,
        'attachments',
        'v1',
        image ? 'objects' : 'files',
        sha.slice(0, 2),
        sha,
        ...(image ? [] : [name]),
      )
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, data)
      attachments.push({ type: image ? 'image' : 'file', attachment: ref })
      expectedUploads.push([name, sha])
    }
  }
  const historical = process.env.TM_HISTORY === '1'
  function change(id, operation, revision, time) {
    const common = { kind: 'goal/change', version: 1, operation }
    return original.append(
      'goal/change',
      operation === 'clear'
        ? { ...common, cleared: { id, revision }, clearedAt: time }
        : {
            ...common,
            roundsStarted: 0,
            createdAt: time - revision + 1,
            updatedAt: time,
            goal: {
              id,
              revision,
              phase: operation === 'create' ? 'active' : 'complete',
              objective: 'Check sample notes',
              maxGoalRounds: 5,
            },
          },
    )
  }
  const events = [
    title,
    ...(historical
      ? [change('demo-a', 'create', 1, 100), change('demo-a', 'complete', 2, 101)]
      : []),
    ...appendTurn(
      original,
      host.llm,
      1,
      firstFile ? 'first-file' : 'completed',
      firstFile ? attachments : [],
    ),
    ...(firstFile
      ? [
          original.append('agent/inbox/spliced', {
            target: 'next-step',
            start: 0,
            inserted: [],
            removedCount: 1,
            outcome: 'canceled',
          }),
        ]
      : []),
    ...appendTurn(original, host.llm, 2, scenario, secondFile ? attachments : []),
    ...(historical
      ? [
          change('demo-b', 'create', 1, 200),
          change('demo-b', 'complete', 2, 201),
          change('demo-b', 'clear', 3, 202),
        ]
      : []),
    ...(firstFile
      ? [
          original.append('goal/change', {
            kind: 'goal/change',
            version: 1,
            operation: 'clear',
            cleared: { id: 'demo-goal', revision: 2 },
            clearedAt: 300,
          }),
        ]
      : []),
  ]
  await withStore(host, root, (db) => persist(db, original, events))
  const backup = join(temp, 'audit')
  await mkdir(backup, { mode: 0o700 })
  const logPath = await withStore(host, root, (db) => db.locate(original.header).path)
  const digest = createHash('sha256')
    .update(await readFile(logPath))
    .digest('hex')
  const audit = JSON.parse(
    execFileSync(
      process.execPath,
      [
        join(installed, 'bin/audit.mjs'),
        '--source',
        logPath,
        '--cwd',
        cwd,
        '--id',
        source,
        '--sha256',
        digest,
        '--backup',
        backup,
      ],
      {
        cwd,
        env: {
          HOME: temp,
          DSH_HOME: temp,
          PATH: process.env.PATH,
          ...(process.env.DSH_ROOT ? { DSH_ROOT: process.env.DSH_ROOT } : {}),
        },
        encoding: 'utf8',
      },
    ),
  )
  assert.equal(audit.ok, true)
  assert.equal(audit.turns, 2)
  browser = await chromium.launch({ executablePath: exe, headless: true, chromiumSandbox: true })
  if (historical) {
    await open(true)
    for (const side of ['user', 'assistant']) {
      const label = side === 'user' ? 'Question 2' : 'Answer 2'
      await page.getByText(label, { exact: true }).first().hover()
      await page.locator(`[data-tmr=${side}]`).nth(1).click()
      const modal = page.locator('.tmr-dialog[open]')
      await modal.getByText(/分支保留当时已完成的目标/).waitFor()
      await modal
        .getByRole('button', { name: side === 'user' ? '回溯并编辑' : '回溯并继续' })
        .click()
      await page.locator('button.tmr-back').first().waitFor()
      if (side === 'user')
        await page.waitForFunction(() =>
          [...document.querySelectorAll('[contenteditable=true],textarea')].some(
            (e) => (e.value || e.innerText || '').trim() === 'Question 2',
          ),
        )
      await page.getByText('时光机', { exact: true }).first().click()
      await page.locator('.tm-view nav button').first().waitFor()
      assert.equal(await page.locator('.tm-view nav button').count(), side === 'user' ? 1 : 2)
      await page.locator('.tm-view').getByText('分支点目标', { exact: true }).waitFor()
      await page.locator('button.tmr-back').first().click()
      if (!(await page.locator('[data-tmr=user]').first().isVisible()))
        await page.getByText('对话', { exact: true }).first().click()
      await page.locator('[data-tmr=user]').nth(1).waitFor()
    }
    await browser.close()
    browser = null
    await stop()
    await withStore(host, root, async (db) => {
      const cuts = []
      for (const { header } of await db.list()) {
        const h = await db.open(header.id, 'read')
        try {
          const rows = (await h.read()).events
          if (header.id === source) {
            assert.deepEqual(rows.slice(0, events.length), events)
            continue
          }
          if (!header.isSeeded) continue
          const n = h.inheritedEventCount
          assert.deepEqual(rows.slice(0, n), events.slice(0, n))
          assert.equal(rows[n - 1].type, 'turn/end')
          assert.deepEqual(
            rows.filter((e) => e.type === 'goal/change').map((e) => e.data.goal?.phase),
            ['active', 'complete'],
          )
          cuts.push(rows.filter((e) => e.type === 'turn/end').length)
        } finally {
          await h.close()
        }
      }
      assert.deepEqual(cuts.sort(), [1, 2])
    })
    console.log(
      'PASS: historical goal complete, later goal cleared, both rewind paths and cold prefixes',
    )
  } else if (firstFile || secondFile) {
    await open(true)
    const modal = page.locator('.tmr-dialog[open]')
    const uploads = [],
      responses = []
    let exports = 0
    const textOnly = process.env.TM_TEXT_ONLY === '1'
    await page.route('**/api/session.export?*', (route) => {
      const url = new URL(route.request().url())
      assert.equal(url.searchParams.get('includeDescendants'), 'false')
      assert.equal(url.searchParams.get('sessionId'), source)
      exports++
      return exports === 1 ? route.fulfill({ status: 503, body: 'offline' }) : route.continue()
    })
    page.on('request', (req) => {
      if (req.url().includes('/api/session/uploadFileBinary?')) {
        const url = new URL(req.url())
        assert.notEqual(url.searchParams.get('sessionId'), source)
        uploads.push([
          url.searchParams.get('name'),
          createHash('sha256').update(req.postDataBuffer()).digest('hex'),
        ])
      }
    })
    const done = Promise.withResolvers()
    await page.route('**/api/session/uploadFileBinary?*', async (route) => {
      try {
        const response = await route.fetch({ maxRedirects: 0 })
        const body = await response.json()
        await route.fulfill({ response })
        responses.push([response.status(), body.ok, Object.keys(body)])
        if (responses.length === 3) done.resolve()
      } catch (error) {
        done.reject(error)
      }
    })
    const clickFirst = async () => {
      await page
        .getByText(secondFile ? 'Question 2' : 'Question 1', { exact: true })
        .first()
        .hover()
      await page
        .locator('[data-tmr=user]')
        .nth(secondFile ? 1 : 0)
        .click()
      await modal.getByText('带回全部附件（3）', { exact: true }).waitFor()
      assert(await modal.getByRole('checkbox').isChecked())
      assert.deepEqual(
        await modal.locator('bdi').allTextContents(),
        expectedUploads.map((x) => x[0]),
      )
      assert((await modal.innerText()).includes(secondFile ? '保留到第 1 轮' : '不继承历史'))
      if (process.env.TM_SCREENSHOT === '1')
        await modal.screenshot({ path: 'assets/attachments.png', animations: 'disabled' })
      await modal.getByRole('checkbox').uncheck()
      await modal.getByRole('button', { name: '仅回填文字' }).waitFor()
      await modal.getByRole('checkbox').check()
    }
    await clickFirst()
    await page.keyboard.press('Escape')
    await modal.waitFor({ state: 'detached' })
    await clickFirst()
    assert.equal(exports, 0)
    if (textOnly) {
      await modal.getByRole('checkbox').uncheck()
      assert(!(await modal.innerText()).includes('完整导出包'))
      await modal.getByRole('button', { name: '仅回填文字' }).click()
    } else {
      if (process.env.TM_SCREENSHOT === '1')
        await modal.screenshot({ path: 'assets/attachments.png', animations: 'disabled' })
      await modal.getByRole('button', { name: '带附件回溯' }).click()
      await modal.getByRole('button', { name: '重试读取' }).waitFor()
      assert.equal(uploads.length, 0)
      assert.equal(exports, 1)
      await modal.getByRole('button', { name: '重试读取' }).click()
    }
    await page.locator('button.tmr-back').first().waitFor()
    await page.waitForFunction(
      (text) =>
        [...document.querySelectorAll('[contenteditable=true],textarea')].some(
          (e) => (e.value || e.innerText || '').trim() === text,
        ),
      secondFile ? 'Question 2' : 'Question 1',
    )
    if (textOnly) {
      assert.equal(exports, 0)
      assert.equal(uploads.length, 0)
      assert.equal(await page.getByText('sample.zip', { exact: true }).count(), 0)
      console.log('PASS: explicit text-only confirmation skips all export and upload requests')
    } else {
      await page.getByText('sample.zip', { exact: true }).first().waitFor()
      assert(!/fixture queue|Answer 2/.test(await page.locator('body').innerText()))
      assert.equal((await page.locator('body').innerText()).includes('Answer 1'), secondFile)
      await Promise.race([
        done.promise,
        new Promise((_, reject) =>
          setTimeout(() => reject(Error('upload timeout')), 15000).unref(),
        ),
      ])
      console.log('upload checks', responses)
      assert.deepEqual(uploads.slice().sort(), expectedUploads.slice().sort())
      assert.equal(responses.length, 3)
      for (const [status, ok] of responses) {
        assert.equal(status, 200)
        assert.equal(ok, true)
      }
      assert.equal(exports, 2)
      console.log(
        'PASS: preflight, retry, ZIP/image/duplicate names, exact upload bytes and host acceptance',
      )
      assert.equal(await page.getByText('sample.zip', { exact: true }).count(), 2)
    }
    await page.locator('button.tmr-back').first().click()
    await page.getByText('Question 2', { exact: true }).first().waitFor()
    await browser.close()
    browser = null
    await stop()
    await withStore(host, root, async (db) => {
      const all = await db.list()
      let originalSeen = false,
        blanks = 0,
        branches = 0
      for (const { header } of all) {
        const handle = await db.open(header.id, 'read')
        try {
          const rows = (await handle.read()).events
          if (header.id === source) {
            originalSeen = true
            assert.deepEqual(rows.slice(0, events.length), events)
            assert.equal(rows.filter((e) => e.type === 'user/message').length, 2)
          } else if (header.isSeeded) {
            branches++
            assert.equal(rows.filter((e) => e.type === 'user/message').length, 1)
            assert.equal(rows.filter((e) => e.type === 'turn/end').length, 1)
          } else {
            blanks++
            assert(!header.isSeeded)
            assert(
              !rows.some((e) =>
                [
                  'turn/start',
                  'user/message',
                  'assistant/message',
                  'agent/inbox/spliced',
                  'goal/change',
                ].includes(e.type),
              ),
            )
          }
        } finally {
          await handle.close()
        }
      }
      assert(originalSeen && (secondFile || blanks > 0))
      assert.equal(branches, secondFile ? 1 : 0)
    })
    console.log('PASS: user message / attachment choices / no send / source intact')
  } else if (scenario) {
    await open(true)
    await page.getByText('Question 1', { exact: true }).first().waitFor()
    console.log('stopped scenario', scenario, 'tails', await page.locator('.tmr-tail').count())
    const modal = page.locator('.tmr-dialog[open]')
    if (scenario !== 'auto') {
      await page.getByText('Question 2', { exact: true }).first().hover()
      await page.locator('[data-tmr=user]').nth(1).click()
      await modal.getByRole('button', { name: '回溯并编辑' }).click()
      await page.locator('.tmr-back').first().waitFor()
      await page.waitForFunction(() =>
        [...document.querySelectorAll('[contenteditable=true],textarea')].some(
          (e) => (e.value || e.innerText || '').trim() === 'Question 2',
        ),
      )
      await page.locator('button.tmr-back').first().click()
    }
    const tail = page.locator('.tmr-tail button').last()
    await tail.click()
    await modal.getByRole('button', { name: '创建并打开分支' }).waitFor()
    assert((await modal.innerText()).includes('不自动重试'))
    await modal.getByRole('button', { name: '创建并打开分支' }).click()
    await page.locator('button.tmr-back').first().waitFor()
    await page.getByText('时光机', { exact: true }).first().click()
    const panel = page.locator('.tm-view')
    await panel.locator('nav button').nth(1).waitFor()
    assert(await panel.getByRole('button', { name: '从此处创建分支' }).isEnabled())
    if (scenario === 'auto') assert((await panel.innerText()).includes('暂停'))
    await browser.close()
    browser = null
    await stop()
    await withStore(host, root, async (db) => {
      let copies = 0,
        short = 0,
        originals = 0
      for (const { header } of await db.list()) {
        const handle = await db.open(header.id, 'read')
        try {
          const rows = (await handle.read()).events,
            ends = rows.filter((e) => e.type === 'turn/end')
          if (!ends.length) continue
          if (ends.length === 1) {
            short++
            continue
          }
          assert.equal(ends.length, 2)
          assert.deepEqual(ends.at(-1).data.reason, events.at(-1).data.reason)
          assert.equal(rows.filter((e) => e.type === 'user/message').length, 2)
          if (scenario === 'auto')
            assert.deepEqual(
              rows.filter((e) => e.type === 'goal/change').map((e) => e.data.goal.phase),
              ['active', 'paused'],
            )
          if (header.id === source) originals++
          else {
            copies++
            assert.equal(handle.inheritedEventCount, events.length)
          }
        } finally {
          await handle.close()
        }
      }
      assert.equal(originals, 1)
      assert.equal(copies, 1)
      assert.equal(short, scenario === 'auto' ? 0 : 1)
    })
    console.log('PASS: preserved ending and inherited history after cold read', scenario)
  } else if (process.env.TM_INLINE === '1') {
    await open(true)
    const user = page.locator('[data-tmr=user]'),
      reply = page.locator('[data-tmr=assistant]')
    await page.getByText('Question 2', { exact: true }).first().waitFor()
    console.log('chat buttons:', await user.count(), await reply.count())
    const modal = page.locator('.tmr-dialog[open]')
    await page.getByText('Answer 1', { exact: true }).first().hover()
    await reply.first().focus()
    await page.keyboard.press('Enter')
    await modal.getByRole('button', { name: '回溯并继续' }).waitFor()
    assert((await modal.innerText()).includes('后续 1 轮'))
    assert(await modal.evaluate((e) => e.querySelector('[data-cancel]') === document.activeElement))
    await page.keyboard.press('Escape')
    await modal.waitFor({ state: 'detached' })
    await page.getByText('Question 2', { exact: true }).first().hover()
    await user.nth(1).hover()
    if (process.env.TM_SCREENSHOT === '1') {
      await page.waitForFunction(
        () =>
          Number(
            getComputedStyle(document.querySelectorAll('[data-tmr=user] .tmr-tip')[1]).opacity,
          ) === 1,
      )
      const rect = await user.nth(1).boundingBox()
      assert(rect)
      await page.screenshot({
        path: 'assets/inline.png',
        clip: {
          x: Math.max(0, rect.x - 420),
          y: Math.max(0, rect.y - 128),
          width: 500,
          height: 184,
        },
      })
    }
    await user.nth(1).click()
    await modal.getByRole('button', { name: '回溯并编辑' }).waitFor()
    assert((await modal.innerText()).includes('Question 2'))
    const colors = await modal.evaluate((e) => [
      getComputedStyle(e).color,
      getComputedStyle(e).backgroundColor,
      getComputedStyle(e.querySelector('.tmr-primary')).backgroundColor,
    ])
    console.log('dialog foreground, background, CTA', colors)
    assert.notEqual(colors[0], colors[1])
    assert.notEqual(colors[1], colors[2])
    if (process.env.TM_SCREENSHOT === '1')
      await modal.screenshot({ path: 'assets/rewind.png', animations: 'disabled' })
    await page.setViewportSize({ width: 390, height: 812 })
    assert(
      await modal.evaluate(
        (e) => e.scrollWidth <= e.clientWidth + 1 && e.getBoundingClientRect().left >= 0,
      ),
    )
    await page.setViewportSize({ width: 1366, height: 850 })
    await modal.getByRole('button', { name: '回溯并编辑' }).click()
    await page.locator('button.tmr-back').first().waitFor()
    await page.waitForFunction(() =>
      [...document.querySelectorAll('[contenteditable=true],textarea')].some(
        (e) => (e.value || e.innerText || '').trim() === 'Question 2',
      ),
    )
    await page.locator('button.tmr-back').first().click()
    await user.nth(1).waitFor()
    await page.getByText('Answer 1', { exact: true }).first().hover()
    await reply.first().click()
    await modal.getByRole('button', { name: '回溯并继续' }).click()
    await page.locator('button.tmr-back').first().waitFor()
    await page.getByText('Answer 1', { exact: true }).first().waitFor()
    assert.equal(await user.count(), 1)
    await page.locator('button.tmr-back').first().click()
    await user.nth(1).waitFor()
    await page.getByText('Question 1', { exact: true }).first().hover()
    await user.first().click()
    await modal.getByRole('button', { name: '回溯并编辑' }).click()
    await page.locator('button.tmr-back').first().waitFor()
    await page.waitForFunction(() =>
      [...document.querySelectorAll('[contenteditable=true],textarea')].some(
        (e) => (e.value || e.innerText || '').trim() === 'Question 1',
      ),
    )
    await browser.close()
    browser = null
    await stop()
    await withStore(host, root, async (db) => {
      const ids = (await db.list()).map((r) => r.header.id)
      const counts = []
      for (const id of ids) {
        const h = await db.open(id, 'read')
        try {
          const rows = (await h.read()).events
          const n = rows.filter((e) => e.type === 'user/message').length
          counts.push(n)
          if (id === source) assert.equal(n, 2)
          if (n === 1)
            assert.equal(
              rows.filter((e) => e.type === 'session/end-seed' && e.data.inherited).length,
              1,
            )
        } finally {
          await h.close()
        }
      }
      console.log('message counts', counts)
      assert.deepEqual(counts.filter(Boolean).sort(), [1, 1, 2])
    })
    console.log('PASS: both inline anchors, cancel, draft, return and cold reads')
  } else {
    await open()
    const panel = page.locator('.tm-view')
    assert.equal(await panel.locator('nav button').count(), 2)
    const filter = panel.getByRole('searchbox')
    await filter.fill('no_such_question')
    await panel.getByText('清空搜索', { exact: true }).click()
    await panel.getByText('第 1 轮', { exact: true }).click()
    const click = (name) => panel.getByRole('button', { name, exact: true }).click()
    const shot = async (name) => {
      if (process.env.TM_SCREENSHOT === '1') await panel.screenshot({ path: `assets/${name}.png` })
    }
    await click('编辑为草稿')
    await page.waitForFunction(
      () => document.querySelector('.tm-draft[open] textarea')?.value === 'Question 1',
    )
    assert.equal(await panel.getByLabel('用户消息草稿').inputValue(), 'Question 1')
    await panel.getByLabel('用户消息草稿').fill('Not sent')
    await click('关闭并丢弃')
    await panel.getByLabel('本轮书签').fill('Milestone')
    await click('添加书签')
    await shot('timeline')
    await click('进度与书签')
    await panel.locator('.tm-progress button').filter({ hasText: 'Milestone' }).click()
    await panel.getByText('第 1 轮结束后', { exact: true }).waitFor()
    await click('文件检查点')
    await panel.locator('textarea').fill('src/main.js')
    assert(
      (await panel.locator('.tm-command code').textContent()).includes('--turn 1 -- src/main.js'),
    )
    const local = (...args) =>
      JSON.parse(
        execFileSync(process.execPath, [join(installed, 'bin/snapshots.mjs'), ...args], {
          cwd,
          env: { HOME: temp, PATH: process.env.PATH },
          encoding: 'utf8',
        }),
      )
    await mkdir(join(cwd, 'src'))
    const files = ['src/main.js', 'app.js']
    for (const path of files) await writeFile(join(cwd, path), 'before\n')
    const saved = local('save', '--session', source, '--turn', '1', '--', ...files)
    for (const path of files) await writeFile(join(cwd, path), 'after\n')
    const receipt = local('diff', saved.id)
    await panel.locator('.tm-files input[type=file]').setInputFiles({
      name: 'diff.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(receipt)),
    })
    await panel.locator('.tm-file').first().waitFor()
    await panel.getByLabel(/已核对差异/).check()
    assert((await panel.innerText()).includes('dsh-time-snapshot restore'))
    await panel.locator('.tm-file input').last().uncheck()
    assert(!(await panel.innerText()).includes('dsh-time-snapshot restore'))
    await shot('files')
    const only = local('diff', saved.id, '--', files[1])
    await panel.locator('.tm-files input[type=file]').setInputFiles({
      name: 'one.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(only)),
    })
    await page.waitForFunction(() => document.querySelectorAll('.tm-file').length === 1)
    await panel.getByLabel(/已核对差异/).check()
    const expected = `dsh-time-snapshot restore ${saved.id} --expect ${only.preview} -- ${files[1]}`
    assert.equal(
      await panel.locator('.tm-command code').filter({ hasText: 'snapshot restore' }).textContent(),
      expected,
    )
    const restored = local('restore', saved.id, '--expect', only.preview, '--', files[1])
    assert.deepEqual(restored.restored, [files[1]])
    assert.equal(await readFile(join(cwd, files[1]), 'utf8'), 'before\n')
    assert.equal(await readFile(join(cwd, files[0]), 'utf8'), 'after\n')
    await click('会话中心')
    await panel.getByText('备份与恢复诊断', { exact: true }).click()
    await panel.locator('.tm-inspect input[type=file]').setInputFiles({
      name: 'audit.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(audit)),
    })
    await panel.getByText(/本地回执（未认证）：通过/).waitFor()
    const download = page.waitForEvent('download')
    await click('导出诊断摘要')
    const file = await download
    const report = JSON.parse(await readFile(await file.path(), 'utf8'))
    assert.equal(report.sessionId, source)
    assert.equal(report.offlineReceipt.sha256, digest)
    assert(!JSON.stringify(report).includes('Question 1'))
    await shot('center')
    await click('时间线')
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
    await click('版本树')
    const tree = panel.locator('.tmv-tree')
    assert.equal(await tree.locator('li').count(), 2)
    await click('对比回合')
    await panel
      .locator('.tmv-result')
      .getByText(/差异 1 轮/)
      .waitFor()
    await shot('versions')
    await click('重命名')
    await panel.getByLabel('分支名称').fill('Branch demo')
    await click('保存名称')
    await tree.getByText('Branch demo', { exact: true }).waitFor()
    await click('时间线')
    await click('打开分支')
    if (!(await page.locator('.tm-view').isVisible()))
      await page.getByText('时光机', { exact: true }).first().click()
    await page.waitForFunction(() =>
      document.querySelector('.tm-view header')?.innerText.includes('1 个闭合回合'),
    )
    await click('进度与书签')
    await panel.locator('.tm-progress button').filter({ hasText: 'Milestone' }).click()
    if (!(await page.locator('.tm-view').isVisible()))
      await page.getByText('时光机', { exact: true }).first().click()
    await page.waitForFunction(() =>
      document.querySelector('.tm-view header')?.innerText.includes('2 个闭合回合'),
    )
    await panel.getByText('第 1 轮结束后', { exact: true }).waitFor()
    await page.reload({ waitUntil: 'domcontentloaded' })
    if (!(await page.locator('.tm-view').isVisible()))
      await page.getByText('时光机', { exact: true }).first().click()
    await click('版本树')
    await panel.locator('.tmv-tree li').nth(1).waitFor()
    await click('进度与书签')
    await panel.locator('.tm-progress button').filter({ hasText: 'Milestone' }).waitFor()
    await click('会话中心')
    await panel.getByRole('searchbox').fill(source)
    await panel.locator('.tm-center nav button').first().click()
    await click('归档会话…')
    await panel.getByText('确认归档', { exact: true }).click()
    await page.waitForFunction(
      () =>
        !document.querySelector('.tm-view') ||
        document.querySelector('.tm-view').innerText.includes('已归档'),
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
    await page.locator('.tm-view').getByRole('button', { name: '会话中心', exact: true }).click()
    await page.locator('.tm-view').getByRole('button', { name: '归档', exact: true }).click()
    await page.locator('.tm-center nav button').first().click()
    await page.getByRole('button', { name: '恢复归档…', exact: true }).click()
    await page.getByRole('button', { name: '确认恢复', exact: true }).click()
    await page
      .locator('.tm-center')
      .getByRole('button', { name: '归档会话…', exact: true })
      .waitFor()
    await browser.close()
    browser = null
    await stop()
    assert(
      !JSON.parse(
        await readFile(join(temp, 'storages', 'workspace.json'), 'utf8'),
      ).global.archivedSessionIds.includes(source),
    )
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
  }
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
