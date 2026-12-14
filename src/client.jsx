import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  history,
  membership,
  restriction,
  goalNotice,
  Problem,
  canEdit,
  endingLabel,
} from './history.js'
import { archiveSource, branch, verify } from './actions.js'
import css from './style.css'
import { createLibrary, checkpointPoints } from './library.js'
import { Center, Bookmark } from './Center.jsx'
import { Versions } from './Versions.jsx'
import { Draft } from './Draft.jsx'
import { registerRewind } from './Rewind.jsx'
import { Files } from './Files.jsx'

export const inject = [
  'slots',
  'sessions',
  'workspaces',
  'uiWorkspace',
  'remote',
  'remote.session',
  'locale',
]
const messages = {
  invalid: '历史记录不完整或分支边界异常，未通过校验。',
  read: '读取失败。请确认会话权限与连接。',
  limit: '历史超出本版检查上限。请在原生轨迹中查看。',
  unavailable: '等待会话和工作区列表同步。',
  unsupported: '空会话、子代理或待迁移记录仅供查看。',
  archived: '此会话已归档。',
  group: '未核实工作区归属。请先确认侧栏分组，暂不创建分支。',
  busy: '会话尚未空闲。请先停止正在执行的回合，确认任务、队列和审批已处理，再重试。',
  pending: '这一轮结束时仍有待处理的工作，不能作为安全分支点。',
  boundary: '无法唯一定位这条消息。请在时间线核对回合。',
  ending: '这不是宿主支持的回合结束记录。请核对时间线。',
  origin: '此记录不属于用户或目标回合，不能作为分支点。',
  foreign: '不能从其他参与者的输入回溯。',
  blocked: '此轮已阻塞，仅可查看。',
  goal: '当前会话仍有目标，暂不能从首轮新建空白草稿。',
  goalActive: '原会话的目标仍在进行中，请先核对目标状态。',
  goalBlocked: '原会话当前目标已阻塞，此位置只读。',
  goalCut: '所选位置的目标当时仍在进行或已阻塞，请选择目标已完成或无目标的回合。',
  goalPaused: '此位置跨越了暂停目标的变更，无法原样保留暂停状态。',
  goalUnknown: '无法识别目标状态，请刷新时间线后核对。',
  changed: '会话或工作区已经变化。请刷新时间线后重新核对。',
  uncertain: '没有拿到可靠回执。请先在侧栏核对是否已创建，勿直接重复操作。',
  archive: '未确认原会话归档，请查看侧栏。不会强制停止活动。',
  open: '无法切换会话。请在侧栏核对分支 ID。',
}
const phases = { active: '进行中', paused: '暂停', blocked: '阻塞', complete: '已完成', none: '无' }
const label = (point) => point.text || (point.human ? '附件或空文本' : '自动回合')
const when = (ms) =>
  Number.isFinite(ms)
    ? new Date(ms).toLocaleString('zh-CN', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      })
    : '—'
const errorText = (e, fallback) =>
  messages[e instanceof Problem ? e.code : fallback] || messages.invalid
function useStore(store) {
  return useSyncExternalStore(
    (fn) => store.subscribe(fn),
    () => store.getSnapshot(),
  )
}
function Browser({ s, id }) {
  const list = useStore(s.sessions.list),
    groups = useStore(s.workspaces.list)
  const library = useSyncExternalStore(s.library.subscribe, s.library.getSnapshot)
  const [tab, change] = useState('时间线')
  const [notice, notify] = useState('')
  const [jump, setJump] = useState(() => s.jumps.get(id))
  const { group, row, issue } = membership(s, id)
  const parent = library.links.find((l) => l.child === id)?.parent
  const parentAvailable = parent && list.ids.includes(parent) && !membership(s, parent).issue
  const [log, setLog] = useState(null),
    [selected, select] = useState(null),
    [query, search] = useState('')
  const [receipt, setReceipt] = useState(null),
    [confirm, setConfirm] = useState(null),
    [error, setError] = useState('')
  const [loading, setLoading] = useState(false),
    [busy, setBusy] = useState(false),
    [reload, setReload] = useState(0)
  const [count, setCount] = useState(50),
    [uncertain, setUncertain] = useState(false)
  const life = useRef(null),
    dialog = useRef(null),
    guard = useRef(false)
  useEffect(() => {
    const stop = new AbortController()
    life.current = stop
    setLoading(true)
    setLog(null)
    setError('')
    select(null)
    setConfirm(null)
    history(s.api, id, AbortSignal.any([stop.signal, AbortSignal.timeout(45000)]))
      .then((data) => {
        if (!stop.signal.aborted) {
          setLog(data)
          const target =
            jump &&
            data.turns.find(
              (t) => t.end === jump.end && t.turn === jump.turn && t.time === jump.time,
            )
          if (jump && !target) notify('历史与书签不匹配，未跳转。')
          if (jump) {
            s.jumps.delete(id)
            setJump(null)
          }
          select((target ?? data.turns.at(-1))?.end)
          if (target) setCount(Math.max(50, data.turns.length - data.turns.indexOf(target)))
        }
      })
      .catch((e) => {
        if (!stop.signal.aborted) setError(errorText(e, 'read'))
      })
      .finally(() => {
        if (!stop.signal.aborted) setLoading(false)
      })
    return () => stop.abort()
  }, [id, s, reload])
  useEffect(() => {
    if (confirm) dialog.current?.showModal()
    else dialog.current?.close()
  }, [confirm])
  const filtered =
    log?.turns
      .filter((p) => `${p.turn} ${label(p)}`.toLowerCase().includes(query.trim().toLowerCase()))
      .reverse() ?? []
  const point = filtered.find((t) => t.end === selected) ?? filtered[0]
  const hold = issue || (log && restriction(log, point))
  const source = { id, log, point, owner: group?.workspaceId, cwd: row?.cwd }
  const run = async (action) => {
    if (guard.current) return
    guard.current = true
    setBusy(true)
    setError('')
    setConfirm(null)
    const signal = AbortSignal.any([life.current.signal, AbortSignal.timeout(20000)])
    try {
      if (action === 'branch') {
        const result = await branch(s, source, signal)
        if (result.verified) {
          if (!s.library.link(id, result.child, point))
            notify('分支已创建，但浏览器未能保存版本关系。')
        }
        setReceipt({ ...result, source })
      } else if (action === 'verify') {
        const result = await verify(s, receipt.source, receipt.child, signal)
        if (result.verified && !s.library.link(id, result.child, receipt.source.point))
          notify('版本关系未保存。')
        setReceipt({ ...result, source: receipt.source })
      } else if (action === 'archive') {
        await archiveSource(s, receipt.source, receipt, signal)
        setReceipt({ ...receipt, archived: true })
      } else if (action === 'open') await s.ui.openSession(receipt.child)
      else if (action === 'parent' && parentAvailable) await s.ui.openSession(parent)
    } catch (e) {
      if (e instanceof Problem && e.code === 'uncertain') setUncertain(true)
      setError(errorText(e, action === 'open' ? 'open' : action === 'archive' ? 'archive' : 'read'))
    } finally {
      guard.current = false
      setBusy(false)
    }
  }
  const later = log && point ? log.turns.filter((x) => x.end > point.end).length : 0
  const marks = library.marks.filter((m) => list.ids.includes(m.id))
  const jumpTo = async (target, p) => {
    try {
      if (!list.ids.includes(target) || groups.archivedSessionIds.includes(target)) throw Error()
      if (target !== id) {
        if (p) s.jumps.set(target, { end: p.end, turn: p.turn, time: p.time })
        await s.ui.openSession(target)
        return
      }
      if (p) {
        const index =
          log?.turns.findIndex((t) => t.end === p.end && t.time === p.time && t.turn === p.turn) ??
          -1
        if (index < 0) {
          notify('历史已变化，先刷新时间线再定位。')
          return
        }
        search('')
        select(p.end)
        setCount(Math.max(50, log.turns.length - index))
      }
      change('时间线')
    } catch {
      s.jumps.delete(target)
      notify('会话不可用或已归档。')
    }
  }
  const changeQuery = (v) => {
    search(v)
    setCount(50)
    select(null)
  }
  return (
    <section className="tm-view" aria-label="时光机">
      <style>{css}</style>
      <header>
        <div>
          <h2>时光机</h2>
          <span className="tm-dim">
            {group?.title || group?.path || '未分组'} · {log?.turns.length ?? '—'} 个闭合回合
          </span>
        </div>
        <div className="tm-actions">
          {parentAvailable && (
            <button disabled={busy} onClick={() => run('parent')}>
              返回原会话
            </button>
          )}
          <button disabled={busy || loading} onClick={() => setReload((i) => i + 1)}>
            刷新时间线
          </button>
        </div>
      </header>
      <div className="tm-tabs" role="group" aria-label="时光机功能">
        {['时间线', '版本树', '进度与书签', '文件检查点', '会话中心'].map((key) => (
          <button
            key={key}
            disabled={busy}
            aria-pressed={tab === key}
            onClick={() => {
              change(key)
              notify('')
            }}
          >
            {key}
          </button>
        ))}
      </div>
      {library.warning && (
        <p role="status">浏览器本地索引不可用或存在异常条目，历史仍保存在宿主。</p>
      )}
      {notice && <p role="status">{notice}</p>}
      {tab === '版本树' && (
        <Versions
          s={s}
          id={id}
          links={library.links.filter(
            (l) => list.ids.includes(l.parent) && list.ids.includes(l.child),
          )}
        />
      )}
      {tab === '会话中心' && (
        <Center s={s} id={id} list={list} groups={groups} marks={marks} go={jumpTo} />
      )}
      {tab === '文件检查点' && (
        <Files key={point?.end} id={id} point={point} s={s} files={library.files} />
      )}
      {tab === '进度与书签' && (
        <section className="tm-progress">
          <h3>本会话进度</h3>
          <p>
            目标：{phases[log?.phase] || '未知'} · 已闭合 {log?.turns.length ?? '—'} 轮 · 待处理输入{' '}
            {log?.pending ?? '—'} · 未结作业 {log?.jobs ?? '—'}
          </p>
          <p className="tm-dim">
            自动标记十轮节点、目标阶段变化和异常回合。只用于定位，不重放操作。
          </p>
          {checkpointPoints(log).map((p) => (
            <button key={p.end} className="tm-line" onClick={() => jumpTo(id, p)}>
              第 {p.turn} 轮 · {p.why} · {when(p.time)}
            </button>
          ))}
          <h3>所有书签</h3>
          {!marks.length && <p>在时间线选中回合即可添加书签。</p>}
          {marks.map((m) => (
            <button
              className="tm-line"
              key={m.id + '/' + m.end}
              disabled={groups.archivedSessionIds.includes(m.id)}
              onClick={() => jumpTo(m.id, m)}
            >
              {list.byId[m.id]?.displayTitle || m.id} · 第 {m.turn} 轮 · {m.note || '书签'}
              {groups.archivedSessionIds.includes(m.id) ? '（已归档）' : ''}
            </button>
          ))}
        </section>
      )}
      {tab === '时间线' && (
        <>
          {error && (
            <p role="alert" className="tm-note">
              {error}
            </p>
          )}
          {receipt && (
            <section className="tm-receipt" aria-live="polite">
              <strong>
                {receipt.verified ? '已核对分支历史与工作区' : '分支已生成，归属或历史待核对'}
              </strong>
              <code>{receipt.child}</code>
              <div className="tm-actions">
                <button disabled={busy} onClick={() => run('open')}>
                  打开分支
                </button>
                {!receipt.verified && (
                  <button disabled={busy} onClick={() => run('verify')}>
                    重新核对
                  </button>
                )}
                {receipt.verified && !receipt.archived && !issue && (
                  <button disabled={busy} onClick={() => setConfirm('archive')}>
                    归档原会话…
                  </button>
                )}
                {receipt.archived && <span>原会话已归档</span>}
                <button disabled={busy} onClick={() => setReceipt(null)}>
                  收起回执
                </button>
              </div>
            </section>
          )}
          {loading && <p role="status">正在读取会话历史…</p>}
          {log && (
            <div className="tm-split">
              <div className="tm-index">
                <input
                  type="search"
                  aria-label="搜索用户输入或轮次"
                  placeholder="搜索用户输入或轮次"
                  value={query}
                  onChange={(e) => changeQuery(e.target.value)}
                />
                <nav aria-label="回合时间线">
                  {!filtered.length && (
                    <p>
                      {query ? '没有匹配的回合。' : '还没有已结束的回合。'}{' '}
                      {query && <button onClick={() => changeQuery('')}>清空搜索</button>}
                    </p>
                  )}
                  {filtered.slice(0, count).map((p) => (
                    <button
                      key={p.end}
                      aria-pressed={point?.end === p.end}
                      disabled={busy}
                      onClick={() => select(p.end)}
                    >
                      <span>
                        <b>第 {p.turn} 轮</b>
                        <time>{when(p.time)}</time>
                      </span>
                      <span className="tm-snippet">{label(p)}</span>
                    </button>
                  ))}
                  {filtered.length > count && (
                    <button onClick={() => setCount((n) => n + 50)}>显示更早回合</button>
                  )}
                </nav>
              </div>
              {point && (
                <article>
                  <div className="tm-row">
                    <h3>第 {point.turn} 轮结束后</h3>
                    <span className="tm-badge">{endingLabel(point.reason)}</span>
                  </div>
                  {point.reason !== 'completed' && (
                    <p className="tm-note">将保留本轮已有记录和实际结束状态，不自动重试。</p>
                  )}
                  <p className="tm-preview">{label(point)}</p>
                  {canEdit(point) && (
                    <Draft key={point.end} s={s} id={id} point={point} disabled={busy || !!hold} />
                  )}
                  <Bookmark
                    id={id}
                    point={point}
                    s={s}
                    mark={marks.find(
                      (m) => m.id === id && m.end === point.end && m.time === point.time,
                    )}
                  />
                  <dl>
                    {[
                      ['工作区', group?.title || group?.path || '未分组'],
                      ['分支点', `#${point.end}`],
                      ['当前目标', phases[log.phase] || '未知'],
                      ['分支点目标', phases[point.phase] || '未知'],
                      ['后续历史', `${later} 轮 · 留在原会话`],
                      ['之后的工具调用', `${log.tools - point.toolsThrough} 次`],
                      ['未结作业 / 团队任务', `${log.jobs} / ${log.tasks}`],
                      ['历史成员记录', `${log.members} 人 · 非实时状态`],
                    ].map(([k, v]) => (
                      <div key={k}>
                        <dt>{k}</dt>
                        <dd>{v}</dd>
                      </div>
                    ))}
                  </dl>
                  <p className="tm-dim">
                    只分支对话。文件、远程操作和其他任务不会回滚。不会自动重发消息。
                  </p>
                  {!hold && goalNotice(log, point) && (
                    <p className="tm-note">{goalNotice(log, point)}</p>
                  )}
                  {hold && (
                    <p className="tm-note" role="status">
                      {messages[hold]}
                    </p>
                  )}
                  <button
                    className="tm-primary"
                    disabled={!!hold || busy || !!receipt || uncertain}
                    aria-busy={busy}
                    onClick={() => setConfirm('branch')}
                  >
                    {busy ? '处理中…' : '从此处创建分支'}
                  </button>
                </article>
              )}
            </div>
          )}
        </>
      )}
      <dialog ref={dialog} aria-labelledby="tm-title" onCancel={() => setConfirm(null)}>
        <h3 id="tm-title">
          {confirm === 'archive' ? '归档原会话？' : `保留到第 ${point?.turn} 轮？`}
        </h3>
        <p>
          {confirm === 'archive'
            ? '原会话将从默认列表隐藏并取消置顶，可从归档恢复。不会强制停止任务。'
            : `将在「${group?.title || group?.path}」创建新会话。本轮状态「${endingLabel(point?.reason)}」原样保留。后续 ${later} 轮仅留在原会话。不恢复文件，也不启动目标。`}
        </p>
        <div className="tm-actions">
          <button autoFocus onClick={() => setConfirm(null)}>
            取消
          </button>
          <button
            disabled={busy || !!issue || (confirm === 'branch' && !!hold)}
            onClick={() => run(confirm)}
          >
            {confirm === 'archive' ? '确认归档' : '确认创建'}
          </button>
        </div>
      </dialog>
    </section>
  )
}

export function apply(ctx) {
  const s = {
    library: createLibrary(),
    jumps: new Map(),
    sessions: ctx.get('sessions'),
    workspaces: ctx.get('workspaces'),
    ui: ctx.get('uiWorkspace'),
    api: ctx.get('remote').session,
  }
  registerRewind(ctx, s, messages)
  ctx.slots.inject('conversation.view', () =>
    ctx.slots.register(
      {
        name: 'conversation.view',
        id: 'dsh-time-machine',
        order: 18,
        label: () => '时光机',
        inject: (sessionId) => ({ sourceId: sessionId }),
      },
      ({ sourceId }) => <Browser key={sourceId} id={sourceId} s={s} />,
    ),
  )
}
