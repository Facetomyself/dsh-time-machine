import React, { useEffect, useState, useRef } from 'react'
import { checkpointPoints, directory, readAudit } from './library.js'
import { history } from './history.js'
import { changeArchive } from './actions.js'

const phase = {
  active: '进行中',
  paused: '暂停',
  blocked: '阻塞',
  complete: '已完成',
  none: '无目标',
}
function Note({ s, id, point, mark }) {
  const [note, setNote] = useState(mark?.note ?? ''),
    [error, setError] = useState(false)
  return (
    <div className="tm-mark">
      <label>
        本轮书签
        <input
          value={note}
          maxLength={120}
          placeholder="可选备注，仅保存在本浏览器"
          onChange={(e) => setNote(e.target.value)}
        />
      </label>
      <div className="tm-actions">
        <button onClick={() => setError(!s.library.mark(id, point, note))}>
          {mark ? '更新书签' : '添加书签'}
        </button>
        {mark && (
          <button onClick={() => setError(!s.library.forget(id, point.end))}>移除书签</button>
        )}
        {mark && <span className="tm-dim">已收藏 · 第 {point.turn} 轮</span>}
      </div>
      {error && <p role="alert">书签未保存，请检查浏览器存储权限。</p>}
    </div>
  )
}
export function Bookmark(props) {
  return <Note key={`${props.id}/${props.point.end}/${props.mark?.createdAt ?? ''}`} {...props} />
}

function Download({ report }) {
  const [error, setError] = useState(false)
  const save = () => {
    try {
      const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' })
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = 'session-diagnostic.json'
      a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 1000)
    } catch {
      setError(true)
    }
  }
  return (
    <>
      <button onClick={save}>导出诊断摘要</button>
      {error && <span role="alert">下载失败</span>}
    </>
  )
}
function Inspect({ s, item, go, marks, request, busy }) {
  const [result, setResult] = useState(null),
    [retry, setRetry] = useState(0),
    [audit, setAudit] = useState(null),
    [limit, more] = useState(24)
  useEffect(() => {
    const ac = new AbortController()
    setResult(null)
    history(s.api, item.id, AbortSignal.any([ac.signal, AbortSignal.timeout(45000)]))
      .then((log) => {
        if (!ac.signal.aborted) setResult({ log })
      })
      .catch(() => {
        if (!ac.signal.aborted) setResult({ failed: true })
      })
    return () => ac.abort()
  }, [item.id, retry, s])
  const { log, failed } = result ?? {}
  const report = {
    schema: 'tm-diagnostic-1',
    checkedAt: new Date().toISOString(),
    sessionId: item.id,
    archived: item.archived,
    groupIssue: item.issue,
    history: failed ? 'unverified' : log ? 'readable' : 'pending',
    cursor: log?.cursor,
    turns: log?.turns.length,
    phase: log?.phase,
    open: log?.open,
    jobs: log?.jobs,
    tasks: log?.tasks,
    approvals: log?.approvals,
    queued: log?.pending,
    offlineReceipt: audit?.id ? audit : undefined,
  }
  const checkpoints = checkpointPoints(log)
  async function pick(file) {
    try {
      if (!file || file.size > 32768) throw Error()
      setAudit(readAudit(JSON.parse(await file.text()), item.id))
    } catch {
      setAudit({ error: true })
    }
  }
  return (
    <article className="tm-inspect">
      <h3>{item.title}</h3>
      <code>{item.id}</code>
      <p className="tm-dim">
        {item.group || '未分组'} · {item.archived ? '已归档' : item.running ? '运行中' : '未在运行'}
      </p>
      <button
        disabled={
          busy ||
          item.running ||
          (!item.archived &&
            (!log ||
              !!item.issue ||
              log.open ||
              !!log.pending ||
              !!log.approvals ||
              !!log.tasks ||
              !!log.jobs ||
              !['none', 'paused', 'complete'].includes(log.phase)))
        }
        onClick={() => request({ ...item, cursor: log?.cursor })}
      >
        {item.archived ? '恢复归档…' : '归档会话…'}
      </button>
      {item.issue && (
        <p className="tm-note">
          {item.issue}。核对实际目录、权限和宿主成员索引。不会自动改写工作区。
        </p>
      )}
      {!result && <p role="status">正在只读检查历史…</p>}
      {failed && (
        <p role="alert">
          历史未读到，不能据此认定损坏。请核对访问权限及连接。
          <button onClick={() => setRetry((n) => n + 1)}>重新检查</button>
        </p>
      )}
      {log && (
        <>
          <dl>
            {[
              ['闭合回合', log.turns.length],
              ['目标阶段', phase[log.phase] || '未知'],
              ['未结作业 / 团队任务', `${log.jobs} / ${log.tasks}`],
              ['待处理输入 / 审批', `${log.pending} / ${log.approvals}`],
            ].map(([k, v]) => (
              <div key={k}>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>
          <h4>进度节点</h4>
          {checkpoints.length === 0 && <p>暂无闭合回合</p>}
          {checkpoints.slice(0, limit).map((p) => (
            <button
              key={p.end}
              className="tm-line"
              disabled={item.archived}
              onClick={() => go(item.id, p)}
            >
              第 {p.turn} 轮 · {p.why}
            </button>
          ))}
          {checkpoints.length > limit && (
            <button onClick={() => more((n) => n + 24)}>更多节点</button>
          )}
          {marks.length > 0 && <h4>书签</h4>}
          {marks.map((m) => (
            <button
              key={m.end}
              className="tm-line"
              disabled={item.archived}
              onClick={() => go(item.id, m)}
            >
              第 {m.turn} 轮 · {m.note || '书签'}
            </button>
          ))}
        </>
      )}
      <details>
        <summary>备份与恢复诊断</summary>
        <p>
          摘要不含正文。可交给维护者或 dsh-session-recovery 检查。离线审计请使用随包的
          dsh-time-audit；这里只读取本地 JSON 回执，不上传会话。
        </p>
        <label>
          导入离线校验回执
          <input
            type="file"
            accept=".json,application/json"
            onChange={(e) => pick(e.target.files?.[0])}
          />
        </label>
        {audit && (
          <p role="status">
            {audit.error
              ? '回执无效或不是当前会话。'
              : `本地回执（未认证）：${audit.ok ? '通过' : '未通过'} · ${audit.stage} · ${audit.events ?? '—'} 事件 · ${audit.backupVerified ? '备份已复读' : '备份未核验'} · 参考 SHA-256 ${audit.sha256}`}
          </p>
        )}
        <Download report={report} />
      </details>
    </article>
  )
}

export function Center({ s, id, list, groups, marks, go }) {
  const [query, search] = useState(''),
    [filter, setFilter] = useState('全部'),
    [pick, select] = useState(id),
    [count, setCount] = useState(40)
  const [intent, setIntent] = useState(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const dialog = useRef(null),
    guard = useRef(false)
  useEffect(() => {
    if (intent) dialog.current?.showModal()
    else dialog.current?.close()
  }, [intent])
  const rows = directory(list, groups)
  const filtered = rows.filter(
    (r) =>
      (filter === '全部' ||
        (filter === '归档' && r.archived) ||
        (filter === '异常' && r.issue) ||
        (filter === '书签' && marks.some((m) => m.id === r.id))) &&
      [r.title, r.id, r.group, ...marks.filter((m) => m.id === r.id).map((m) => m.note)]
        .join(' ')
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  )
  const current = filtered.find((r) => r.id === pick) ?? filtered[0]
  const apply = async () => {
    if (guard.current || !intent) return
    guard.current = true
    setBusy(true)
    setError('')
    setIntent(null)
    try {
      const next = intent
      await changeArchive(s, next, AbortSignal.timeout(45000))
      select(next.id)
      setFilter('全部')
      search('')
    } catch {
      setError('状态可能已变化或有活动任务。请核对宿主列表，不会强制停止。')
    } finally {
      guard.current = false
      setBusy(false)
    }
  }
  if (groups.phase !== 'ready' || list.phase !== 'ready' || groups.state !== 'idle')
    return <p role="status">等待工作区和会话列表就绪。</p>
  return (
    <div className="tm-center">
      <div className="tm-actions">
        {['全部', '归档', '书签', '异常'].map((key) => (
          <button
            key={key}
            aria-pressed={filter === key}
            onClick={() => {
              setCount(40)
              setFilter(key)
            }}
          >
            {key}
          </button>
        ))}
      </div>
      <div className="tm-split">
        <div className="tm-index">
          <input
            type="search"
            value={query}
            onChange={(e) => {
              search(e.target.value)
              setCount(40)
            }}
            aria-label="搜索会话"
            placeholder="标题、工作区、ID 或书签"
          />
          <nav aria-label="会话列表">
            {filtered.slice(0, count).map((r) => (
              <button key={r.id} aria-pressed={current?.id === r.id} onClick={() => select(r.id)}>
                <b>{r.title}</b>
                <span className="tm-snippet">
                  {r.group || '未分组'} ·{' '}
                  {r.archived ? '已归档' : r.running ? '运行中' : phase[r.phase] || '可查看'} ·{' '}
                  {r.id.slice(-8)}
                </span>
              </button>
            ))}
            {filtered.length > count && (
              <button onClick={() => setCount((n) => n + 40)}>更多会话</button>
            )}
            {!filtered.length && (
              <p>
                此筛选下没有会话。
                <button
                  onClick={() => {
                    search('')
                    setFilter('全部')
                  }}
                >
                  重置
                </button>
              </p>
            )}
          </nav>
        </div>
        {current && (
          <div>
            <div className="tm-actions">
              <button disabled={current.archived || busy} onClick={() => go(current.id)}>
                打开会话
              </button>
            </div>
            {error && <p role="alert">{error}</p>}
            <Inspect
              request={setIntent}
              busy={busy}
              key={current.id}
              s={s}
              item={current}
              go={go}
              marks={marks.filter((m) => m.id === current.id)}
            />
          </div>
        )}
      </div>
      <dialog ref={dialog} aria-label="确认归档变更" onCancel={() => setIntent(null)}>
        <h3>{intent?.archived ? '从归档中恢复？' : '归档会话？'}</h3>
        <p>
          {intent?.title} · {intent?.id.slice(-8)}
        </p>
        <p>
          {intent?.archived ? '只恢复列表可见性，不启动任务。' : '保留历史并取消置顶，不强停任务。'}
        </p>
        <div className="tm-actions">
          <button autoFocus onClick={() => setIntent(null)}>
            取消
          </button>
          <button onClick={apply} disabled={busy}>
            {intent?.archived ? '确认恢复' : '确认归档'}
          </button>
        </div>
      </dialog>
    </div>
  )
}
