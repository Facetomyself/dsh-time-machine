import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

async function loadHost(temp) {
  try {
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
          join(temp, 'npm-cache'),
        ],
        { encoding: 'utf8' },
      ).trim()
      root = join(globalRoot, '@deepseek-ai', 'dsh')
    }
    const manifest = resolve(root, 'package.json')
    const { name, version } = JSON.parse(await readFile(manifest, 'utf8'))
    assert.equal(name, '@deepseek-ai/dsh')
    const require = createRequire(manifest)
    const load = (pkg) => import(pathToFileURL(require.resolve(`@deepseek-ai/${pkg}`)))
    const { Context } = await load('cordis')
    const plugin = await load('dsh-session-persistence-jsonl')
    const session = await load('dsh-session')
    const llm = await load('dsh-llm')
    return { version, Context, plugin, session, llm }
  } catch (cause) {
    throw new Error(
      'Cannot load local DSH. Set DSH_ROOT to the installed @deepseek-ai/dsh package directory.',
      { cause },
    )
  }
}

async function withStore({ Context, plugin }, root, run) {
  const ctx = new Context()
  const fiber = ctx.plugin(plugin, { root, compression: 'zstd' })
  try {
    await fiber.await()
    return await run(ctx.sessionPersistence)
  } finally {
    await fiber.dispose()
  }
}

function appendTurn(session, llm, turn, mode = 'completed') {
  const auto = mode === 'auto'
  const first = mode === 'first-file'
  const reason =
    mode === 'error' || first
      ? { kind: 'error', error: { code: 'UNKNOWN', message: 'Fixture interrupted' } }
      : auto || mode === 'aborted' || mode === 'empty'
        ? { kind: 'aborted', reason: { kind: 'legacy' } }
        : { kind: mode }
  const goalEvent = (paused) =>
    session.append('goal/change', {
      kind: 'goal/change',
      version: 1,
      operation: paused ? 'pause' : 'create',
      roundsStarted: paused ? 1 : 0,
      createdAt: 100,
      updatedAt: paused ? 200 : 100,
      goal: {
        id: 'demo-goal',
        revision: paused ? 2 : 1,
        phase: paused ? 'paused' : 'active',
        objective: 'Sort sample notes',
        maxGoalRounds: 5,
      },
    })
  const step = 1
  const user = llm.createUserMessage({
    source: auto
      ? { kind: 'goal', goalId: 'demo-goal', revision: 1, round: 1 }
      : { kind: 'user', rpcId: `fixture-${turn}` },
    content: [
      ...(first
        ? [
            {
              type: 'file',
              attachment: { attachmentId: 'b'.repeat(64), name: 'sample.md', bytes: 5 },
            },
          ]
        : []),
      { type: 'text', text: `Question ${turn}` },
    ],
  })
  const block = { type: 'text', text: `Answer ${turn}` }
  const message = llm.createAssistantMessage({
    source: { provider: 'offline', model: 'fixture' },
    content: [block],
  })
  const stream = new llm.AssistantStreamAccumulator()
  const push = (chunk) => stream.push({ time: Date.now(), chunk })
  const events = [
    ...(auto ? [goalEvent(false)] : []),
    session.append('turn/start', { turn }),
    session.append('step/start', { turn, step }),
    session.append('user/message', user, { surfaceOp: 'append' }),
  ]
  if (mode === 'empty') {
    events.push(
      session.append('step/end', { turn, step }),
      session.append('turn/end', { turn, reason }),
    )
    return events
  }
  push({ type: 'block-start', index: 0, blockType: 'text' })
  push({ type: 'text-delta', index: 0, text: block.text })
  push({ type: 'block-end', index: 0, block })
  push({ type: 'finish', reason: { kind: 'stop' } })
  events.push(
    session.append(
      'assistant/message',
      { turn, step, message, stream: stream.snapshot() },
      { surfaceOp: 'append' },
    ),
    ...(first
      ? [
          goalEvent(false),
          session.append('agent/inbox/spliced', {
            target: 'next-step',
            start: 0,
            inserted: [
              llm.createUserMessage({
                source: { kind: 'user', rpcId: 'queued' },
                content: [{ type: 'text', text: 'fixture queue' }],
              }),
            ],
          }),
        ]
      : []),
    session.append('step/end', { turn, step }),
    ...(auto ? [goalEvent(true)] : []),
    session.append('turn/end', { turn, reason }),
  )
  return events
}

async function persist(store, session, events) {
  const handle = await store.create(session.header, {
    inheritedEventCount: session.inheritedEventCount,
  })
  try {
    await handle.append(events)
    await handle.flush()
  } finally {
    await handle.close()
  }
}

export { loadHost, withStore, appendTurn, persist }
