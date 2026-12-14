import { history, Problem } from './history.js'

// Only explicit workspace membership counts. A matching directory or a session's
// own parentId is not evidence of either ownership or a verified branch.
function catalog(s, id) {
  const list = s.sessions.list.getSnapshot()
  const groups = s.workspaces.list.getSnapshot()
  const archived = new Set(groups.archivedSessionIds)
  const choices = new Map()
  if (list.phase !== 'ready' || groups.phase !== 'ready' || groups.state !== 'idle')
    return { choices, archived, issue: 'unavailable' }

  const owners = new Map()
  for (const group of groups.items) {
    for (const key of group.sessionIds) owners.set(key, owners.has(key) ? null : group)
  }
  const owner = owners.get(id)
  if (owner?.workspaceId && owner.path) {
    for (const key of list.ids) {
      if (owners.get(key) !== owner) continue
      const row = list.byId[key]
      if (
        row?.id !== key ||
        row.cwd !== owner.path ||
        row.origin ||
        row.blank ||
        (row.formatStatus && row.formatStatus !== 'current')
      )
        continue
      const title = row.title || row.displayTitle || ''
      choices.set(key, {
        id: key,
        title,
        archived: archived.has(key),
        idle: row.running === false,
      })
    }
  }
  if (!choices.has(id)) return { choices: new Map(), archived, issue: 'group' }
  return { choices, archived, owner: owner.workspaceId }
}

export function versionTree(s, id, links = []) {
  const { choices, archived, issue, owner } = catalog(s, id)
  const parents = new Map(),
    children = new Map()
  for (const link of links) {
    const { parent, child, turn, end } = link
    if (!parent || !child || parent === child) continue
    const old = parents.get(child)
    if (parents.has(child) && (old?.parent !== parent || old.turn !== turn || old.end !== end))
      parents.set(child, null)
    else parents.set(child, link)
  }
  for (const link of parents.values()) {
    if (!link) continue
    if (!children.has(link.parent)) children.set(link.parent, [])
    children.get(link.parent).push(link)
  }

  // Keep gaps explicit so that missing ancestors never turn cousins into children.
  const node = (key) => choices.get(key) ?? { id: key, archived: archived.has(key), missing: true }
  const seen = new Set()
  let root = id
  while (parents.get(root)) {
    if (seen.has(root)) return { owner, choices, nodes: [node(id)], issue: issue || 'conflict' }
    seen.add(root)
    root = parents.get(root).parent
  }
  const nodes = []
  const stack = [{ ...node(root), depth: 0 }]
  while (stack.length) {
    const item = stack.pop()
    nodes.push(item)
    const branches = children.get(item.id) ?? []
    for (let i = branches.length - 1; i >= 0; i--) {
      const link = branches[i]
      stack.push({ ...node(link.child), depth: item.depth + 1, link })
    }
  }
  return { owner, choices, nodes, issue: issue || (parents.get(root) === null ? 'conflict' : null) }
}

const reasons = new Map([
  ['completed', '完成'],
  ['error', '出错'],
  ['aborted', '取消'],
  ['blocked', '阻塞'],
  ['interrupted', '中断'],
  ['forked', '分支收尾'],
])

function summary(turn) {
  if (!turn) return null
  return {
    turn: turn.turn,
    human: turn.human,
    text: turn.human ? turn.text.slice(0, 240) : '',
    reason: reasons.get(turn.reason) || '其他',
    tools: turn.tools,
  }
}

// Align by closed-turn position, not event sequence numbers: forks add records
// of their own and a turn number is not guaranteed to be a unique identifier.
export function compareTurns(left, right) {
  const differences = []
  const a = left.turns.length,
    b = right.turns.length
  let same = 0
  for (let i = 0; i < Math.max(a, b); i++) {
    const x = summary(left.turns[i]),
      y = summary(right.turns[i])
    if (
      x &&
      y &&
      x.turn === y.turn &&
      x.human === y.human &&
      x.text === y.text &&
      x.reason === y.reason &&
      x.tools === y.tools
    )
      same++
    else differences.push({ position: i + 1, left: x, right: y })
  }
  return { a, b, same, differences, open: left.open || right.open }
}

function check(s, id, owner, key) {
  const current = catalog(s, id)
  const target = current.choices.get(key)
  if (!target || current.owner !== owner) throw new Problem('group')
  return target
}

export async function readComparison(s, id, owner, a, b, signal) {
  if (a === b) throw new Problem('invalid')
  const pair = [a, b]
  signal.throwIfAborted()
  pair.forEach((key) => check(s, id, owner, key))
  const stop = new AbortController()
  const request = AbortSignal.any([signal, stop.signal])
  try {
    const [left, right] = await Promise.all(pair.map((key) => history(s.api, key, request)))
    request.throwIfAborted()
    pair.forEach((key) => check(s, id, owner, key))
    return compareTurns(left, right)
  } finally {
    stop.abort()
  }
}

export async function openVersion(s, id, owner, key) {
  const target = check(s, id, owner, key)
  if (target.archived || id === key) throw new Problem('open')
  await s.ui.openSession(key)
}

export async function renameVersion(s, id, owner, key, name) {
  const target = check(s, id, owner, key)
  if (target.archived || !target.idle) throw new Problem('busy')
  const title = name.trim()
  if (!title || title.length > 120 || title === target.title) throw new Problem('title')
  const result = await s.api.rename({ sessionId: key, title })
  const value = result?.value
  if (
    result?.ok !== true ||
    typeof value?.title !== 'string' ||
    !value.title.trim() ||
    !Number.isSafeInteger(value.seq) ||
    value.seq < 0
  )
    throw new Problem('uncertain')
  // A stale or unavailable projection is not a failed write. Never replay it.
  try {
    await s.sessions.refresh()
    return { title: value.title, synced: check(s, id, owner, key).title === value.title }
  } catch {
    return { title: value.title, synced: false }
  }
}
