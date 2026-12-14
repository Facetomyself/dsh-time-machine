export function fake() {
  const row = (id) => ({ id, cwd: '/demo', running: false, blank: false, formatStatus: 'current' })
  const group = { workspaceId: 'demo', title: 'Sample', path: '/demo', sessionIds: ['a'] }
  const groups = { phase: 'ready', state: 'idle', items: [group], archivedSessionIds: [] }
  const list = { phase: 'ready', ids: ['a'], byId: { a: row('a') } }
  const journal = { a: [] }
  const add = (type, data = {}) =>
    journal.a.push({
      seq: journal.a.length,
      time: 1700000000000 + 60000 * journal.a.length,
      type,
      data,
    })
  for (let turn = 1; turn <= 3; turn++) {
    add('turn/start', { turn })
    add('user/message', {
      source: { kind: 'user' },
      content: [
        {
          type: 'text',
          text: ['梳理示例项目的目录结构', '补充日期字段的边界测试', '生成本地测试摘要'][turn - 1],
        },
      ],
    })
    add('tool/call', { arguments: 'hidden tool data' })
    add('assistant/message', { message: { content: [{ type: 'text', text: 'hidden answer' }] } })
    add('turn/end', { turn, reason: { kind: 'completed' } })
  }
  const calls = []
  const store = (value) => ({ getSnapshot: () => value, subscribe: () => () => {} })
  const api = {
    async page({ address, throughSeq, beforeSeq }) {
      const a = journal[address.sessionId],
        cursor = throughSeq ?? a.length - 1
      const end = beforeSeq ?? cursor + 1,
        start = Math.max(0, end - 4)
      return {
        ok: true,
        value: {
          cursor,
          records: a.slice(start, end).map((event) => ({ type: 'event', event })),
          hasMore: start > 0,
        },
      }
    },
    async state({ sessionId }) {
      return {
        ok: true,
        value: {
          cursor: journal[sessionId].length - 1,
          active: true,
          running: false,
          pendingInput: [],
          queue: [],
        },
      }
    },
  }
  const sessions = {
    list: store(list),
    async refresh() {},
    async fork(opts) {
      calls.push(['fork', opts])
      const n = opts.atSeq + 1
      journal.b = [
        ...journal.a.slice(0, n),
        { type: 'session/end-seed', seq: n, data: { inherited: true } },
      ]
      list.ids.push('b')
      list.byId.b = row('b')
      group.sessionIds.push('b')
      return 'b'
    },
  }
  const workspaces = {
    list: store(groups),
    async archiveSession(id, opts) {
      calls.push(['archive', id, opts])
      groups.archivedSessionIds.push(id)
    },
  }
  const ui = {
    openSession(id) {
      calls.push(['open', id])
    },
  }
  return { s: { api, sessions, workspaces, ui }, group, groups, list, journal, calls, add }
}
