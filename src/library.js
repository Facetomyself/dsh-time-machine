import { canEdit } from './history.js'
// A local index, never a second conversation log. One entry per key avoids
// overwriting changes from other tabs. The host remains authoritative for access.
const prefix = 'dsh-time-machine/1/'
const validId = (id) => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id)
const nat = (n) => Number.isSafeInteger(n) && n >= 0
const hex = (s) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s)
const markKey = (id, end) => `mark/${id}/${end}`
export function normalize(key, x) {
  if (!x || !nat(x.createdAt)) return null
  const { id, end, turn, createdAt, parent, child } = x
  if (
    key === `link/${child}` &&
    validId(parent) &&
    validId(child) &&
    parent !== child &&
    nat(end) &&
    nat(turn)
  )
    return { parent, child, end, turn, createdAt }
  if (
    key === markKey(id, end) &&
    validId(id) &&
    nat(turn) &&
    nat(end) &&
    nat(x.time) &&
    typeof x.note === 'string' &&
    x.note.length <= 120
  )
    return { id, end, turn, time: x.time, note: x.note, createdAt }
  if (key === `file/${x.snapshot}` && validId(id) && nat(turn) && hex(x.snapshot))
    return { id, turn, snapshot: x.snapshot, createdAt }
  return null
}
export function createLibrary(getStore = () => window.localStorage, target = window) {
  const listeners = new Set()
  let snapshot
  function scan() {
    const next = { links: [], marks: [], files: [], warning: false }
    try {
      const store = getStore()
      for (let i = 0; i < store.length; i++) {
        const key = store.key(i)
        if (!key?.startsWith(prefix)) continue
        try {
          const x = normalize(key.slice(prefix.length), JSON.parse(store.getItem(key)))
          if (!x) {
            next.warning = true
            continue
          }
          next[x.child ? 'links' : x.snapshot ? 'files' : 'marks'].push(x)
        } catch {
          next.warning = true
        }
      }
    } catch {
      next.warning = true
    }
    next.marks.sort((a, b) => b.createdAt - a.createdAt)
    snapshot = next
    for (const fn of listeners) fn()
  }
  function change(key, value) {
    try {
      const store = getStore()
      if (value == null) store.removeItem(prefix + key)
      else {
        const item = normalize(key, { ...value, createdAt: Date.now() })
        if (!item) return false
        store.setItem(prefix + key, JSON.stringify(item))
      }
      scan()
      return true
    } catch {
      scan()
      return false
    }
  }
  const onChange = (e) => {
    if (!e.key || e.key.startsWith(prefix)) scan()
  }
  scan()
  return {
    getSnapshot: () => snapshot,
    subscribe(fn) {
      if (!listeners.size) target.addEventListener('storage', onChange)
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
        if (!listeners.size) target.removeEventListener('storage', onChange)
      }
    },
    link(parent, child, point) {
      return change(`link/${child}`, { parent, child, turn: point.turn, end: point.end })
    },
    mark(id, point, note) {
      return change(markKey(id, point.end), {
        id,
        turn: point.turn,
        end: point.end,
        time: point.time,
        note: note.trim(),
      })
    },
    forget(id, end) {
      return change(markKey(id, end), null)
    },
    file(id, turn, snapshot) {
      return change(`file/${snapshot}`, { id, turn, snapshot })
    },
    unlinkFile(snapshot) {
      return change(`file/${snapshot}`, null)
    },
  }
}

export function checkpointPoints(log) {
  if (!log) return []
  const result = []
  log.turns.forEach((t, i) => {
    const reasons = []
    if (t.reason !== 'completed') reasons.push('异常结束')
    if (t.phase !== (log.turns[i - 1]?.phase ?? 'none')) reasons.push('目标变更')
    if ((i + 1) % 10 === 0) reasons.push('十轮节点')
    if (i === log.turns.length - 1) reasons.push('最新闭合回合')
    if (reasons.length) result.push({ ...t, why: reasons.join(' · ') })
  })
  return result.reverse()
}

export function directory(list, groups) {
  const owners = new Map(),
    archived = new Set(groups.archivedSessionIds)
  for (const group of groups.items)
    for (const id of group.sessionIds) {
      owners.set(id, owners.has(id) ? null : group)
    }
  return list.ids.flatMap((id) => {
    const row = list.byId[id]
    if (!row || row.origin || row.blank) return []
    const group = owners.get(id)
    const issue = !group
      ? '未分组'
      : group.path !== row.cwd
        ? '路径不一致'
        : row.formatStatus && row.formatStatus !== 'current'
          ? '格式待核对'
          : null
    return [
      {
        id,
        owner: group?.workspaceId,
        title: row.title || row.displayTitle || id,
        cwd: row.cwd,
        group: group?.title || group?.path,
        archived: archived.has(id),
        running: row.running,
        issue,
        phase: row.projectionValues?.goal?.goal?.phase,
      },
    ]
  })
}

export function readAudit(data, id) {
  if (
    data?.schema !== 'tm-audit-1' ||
    data.id !== id ||
    !validId(id) ||
    !hex(data.sha256) ||
    typeof data.ok !== 'boolean' ||
    typeof data.stage !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,60}$/.test(data.stage)
  )
    throw Error('invalid')
  if (
    data.ok !== (data.stage === 'verified') ||
    (data.ok && (data.backupVerified !== true || !nat(data.events) || !nat(data.turns)))
  )
    throw Error('invalid')
  return {
    id,
    ok: data.ok,
    backupVerified: data.backupVerified === true,
    sha256: data.sha256,
    stage: data.stage,
    events: nat(data.events) ? data.events : null,
    turns: nat(data.turns) ? data.turns : null,
  }
}

export async function editableText(api, id, point, signal) {
  const draft = await readDraft(api, id, point, signal)
  if (draft.omitted) throw Error()
  return draft.text
}

export async function readDraft(api, id, point, signal) {
  if (!canEdit(point)) throw Error()
  let beforeSeq = point.end + 1
  const messages = []
  for (let page = 0; page < 128; page++) {
    const r = await api.page(
      {
        address: { kind: 'session', sessionId: id },
        throughSeq: point.end,
        beforeSeq,
        maxMessages: 48,
      },
      signal,
    )
    if (!r.ok || r.value.cursor !== point.end || !r.value.records?.length) throw Error()
    for (const { event: e } of [...r.value.records].reverse()) {
      if (e.seq !== --beforeSeq || e.seq < point.start) throw Error()
      if (e.type === 'user/message' && e.data.source?.kind === 'user') {
        if (e.data.source.principal || e.data.source.rpcId !== point.rpc) throw Error()
        messages.push(e.data.content)
      }
      if (e.seq === point.start) {
        if (
          e.type !== 'turn/start' ||
          e.data.turn !== point.turn ||
          messages.length !== 1 ||
          !Array.isArray(messages[0])
        )
          throw Error()
        // Only explicit, typed attachment references may be omitted. Do not
        // return any filenames, paths, data or attachment identifiers.
        const parts = messages[0].filter((b) => b?.type === 'text')
        const omitted = messages[0].filter(
          (b) =>
            ['file', 'image'].includes(b?.type) &&
            typeof b.attachment?.attachmentId === 'string' &&
            b.attachment.attachmentId.length > 0,
        ).length
        if (parts.length !== 1 || parts.length + omitted !== messages[0].length) throw Error()
        const text = parts[0].text
        if (
          typeof text !== 'string' ||
          !text.trim() ||
          text.length > 65536 ||
          text.trim().slice(0, 240) !== point.text
        )
          throw Error()
        return { text, omitted }
      }
    }
    if (!r.value.hasMore) break
  }
  throw Error()
}
