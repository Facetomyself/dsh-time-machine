import React, { useEffect, useRef, useState } from 'react'
import { versionTree, readComparison, renameVersion, openVersion } from './versions.js'
import css from './versions.css'

const issues = {
  unavailable: '正在等待会话和工作区同步。若长时间未更新，请检查连接。',
  group: '当前会话不可用或无法确认工作区。请在侧栏核对分组和归档状态。',
  conflict: '部分分支关系冲突，已隐藏不确定的连接。仍可手动选择会话对比。',
}

function Turn({ side, point }) {
  return (
    <div>
      <span className="tmv-muted">
        {side} ·{' '}
        {point ? `第 ${point.turn} 轮 · ${point.reason} · 工具 ${point.tools} 次` : '无此轮'}
      </span>
      {point && (
        <div className="tmv-text">{point.text || (point.human ? '附件或空文本' : '自动回合')}</div>
      )}
    </div>
  )
}

function Results({ data }) {
  const [limit, setLimit] = useState(30)
  const { a, b, differences, same, open } = data
  return (
    <section className="tmv-result" aria-label="回合对比结果">
      <p role="status">
        基准 {a} 轮 · 对照 {b} 轮 · 摘要相同 {same} 轮 · 差异 {differences.length} 轮
      </p>
      {open && <p>已跳过尚未结束的回合。</p>}
      {!a && !b ? (
        <p>两边都没有已结束的回合。</p>
      ) : (
        !differences.length && <p>回合摘要相同，不代表完整历史一致。</p>
      )}
      {differences.slice(0, limit).map(({ position, left, right }) => (
        <div className="tmv-difference" key={position}>
          <strong>
            第 {position} 个回合 · {!left ? '仅对照有' : !right ? '仅基准有' : '摘要不同'}
          </strong>
          <div className="tmv-columns">
            <Turn side="基准" point={left} />
            <Turn side="对照" point={right} />
          </div>
        </div>
      ))}
      {limit < differences.length && (
        <button onClick={() => setLimit(limit + 30)}>显示更多差异</button>
      )}
    </section>
  )
}

function Comparison({ s, id, tree }) {
  const { owner, choices, nodes } = tree
  const current = nodes.find((n) => n.id === id)
  const related = [current.link?.parent, ...nodes.map((n) => n.id)].find(
    (key) => key !== id && choices.has(key),
  )
  const [pair, setPair] = useState([id, related || ''])
  const [a, b] = pair
  const [result, setResult] = useState(null)
  const [loading, setLoading] = useState(false)
  const [message, setMessage] = useState('')
  const active = useRef(null)
  const valid = choices.has(a) && choices.has(b) && a !== b
  useEffect(() => () => active.current?.abort(), [])
  useEffect(() => {
    if (!valid) {
      active.current?.abort()
      setLoading(false)
      setResult(null)
    }
  }, [valid])

  function cancel() {
    active.current?.abort()
    setLoading(false)
    setResult(null)
    setMessage('')
  }
  async function compare() {
    if (loading || !valid) return
    cancel()
    const stop = new AbortController()
    active.current = stop
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(45000)])
    setLoading(true)
    try {
      const data = await readComparison(s, id, owner, a, b, signal)
      if (!stop.signal.aborted) setResult(data)
    } catch (e) {
      if (!stop.signal.aborted)
        setMessage(
          signal.aborted
            ? '读取超时，请重新对比。'
            : e?.code === 'limit'
              ? '历史超过检查上限，请打开会话查看原始轨迹。'
              : e?.code === 'group'
                ? issues.group
                : '无法读取完整回合。请检查权限和连接后重新对比。',
        )
    } finally {
      if (!stop.signal.aborted) setLoading(false)
    }
  }

  return (
    <section aria-label="分支对比">
      <h3>分支对比</h3>
      <div className="tmv-columns">
        {['基准会话', '对照会话'].map((label, i) => (
          <label key={label}>
            {label}
            <select
              aria-label={label}
              value={choices.has(pair[i]) ? pair[i] : ''}
              onChange={(e) => {
                cancel()
                setPair(i === 0 ? [e.target.value, b] : [a, e.target.value])
              }}
            >
              <option value="">选择同工作区会话</option>
              {[...choices.values()].map((n) => (
                <option key={n.id} value={n.id}>
                  {n.id === id ? '当前 · ' : ''}
                  {n.archived ? '已归档 · ' : ''}
                  {n.title ? `${n.title} · ` : ''}
                  {n.id}
                </option>
              ))}
            </select>
          </label>
        ))}
      </div>
      <p className="tmv-muted">
        按结束顺序逐轮比较轮次、首条用户输入的前 240
        字、结束状态和工具调用次数。不含回复、推理、工具参数及结果。仅在点击时读取快照。
      </p>
      {choices.size < 2 ? (
        <p>本工作区暂无其他可对比会话。</p>
      ) : (
        a === b && <p>请选择两个不同的会话。</p>
      )}
      <div className="tmv-actions">
        <button
          className="tm-primary"
          disabled={!valid || loading}
          aria-busy={loading}
          onClick={compare}
        >
          {loading ? '正在对比…' : '对比回合'}
        </button>
        {loading && <button onClick={cancel}>取消加载</button>}
      </div>
      {message && <p role="alert">{message}</p>}
      {result && valid && <Results data={result} />}
    </section>
  )
}

function Tree({ s, id, tree }) {
  const { nodes, owner, issue } = tree
  const [edit, setEdit] = useState(null)
  const [busy, setBusy] = useState('')
  const [notice, setNotice] = useState('')
  const lock = useRef(false)
  useEffect(() => {
    if (!edit || busy) return
    const current = nodes.find((node) => node.id === edit.id)
    if (
      owner !== edit.owner ||
      !current?.link ||
      current.missing ||
      current.archived ||
      current.title !== edit.original
    ) {
      setEdit(null)
      setNotice('分支状态或名称已变化，已取消编辑。请核对后重试。')
    }
  }, [edit, busy, nodes, owner])

  async function run(node, rename) {
    if (lock.current || node.missing || node.archived) return
    lock.current = true
    setBusy(node.id)
    setNotice('')
    try {
      if (rename) {
        const receipt = await renameVersion(s, id, owner, node.id, edit.name)
        setEdit(null)
        setNotice(
          receipt.synced
            ? `名称已更新为「${receipt.title}」。`
            : `已保存「${receipt.title}」，列表尚未同步。请在侧栏核对。`,
        )
      } else await openVersion(s, id, owner, node.id)
    } catch {
      setNotice(
        rename
          ? '未确认名称更新。请先在侧栏核对，避免重复提交。'
          : '无法打开会话。请在侧栏核对会话状态。',
      )
    } finally {
      lock.current = false
      setBusy('')
    }
  }

  return (
    <section aria-label="版本树">
      <h3>版本树</h3>
      {issue && <p role="status">{issues[issue]}</p>}
      <ul className="tmv-tree">
        {nodes.map((node) => {
          const { id: key, title, missing, archived, idle, link, depth } = node
          const editing = edit?.id === key && link && !missing && !archived
          const canOpen = !missing && !archived && key !== id
          const canRename =
            link && !missing && !archived && idle && typeof s.api.rename === 'function'
          return (
            <li
              key={key}
              data-session={key}
              aria-current={key === id ? 'true' : undefined}
              style={{ '--tmv-depth': Math.min(depth || 0, 5) }}
            >
              <div className="tmv-entry">
                <div>
                  <div className="tmv-actions">
                    <strong>{missing ? '会话不可用' : title || '未命名会话'}</strong>
                    {key === id && <span className="tmv-mark">当前</span>}
                    {archived && <span className="tmv-mark">已归档</span>}
                    {!missing && !idle && <span className="tmv-mark">运行中</span>}
                  </div>
                  <div className="tmv-muted">{key}</div>
                  {link && (
                    <div className="tmv-muted">
                      从 {link.parent} 第 {link.turn} 轮分出 · #{link.end}
                    </div>
                  )}
                </div>
                {!editing && (canOpen || canRename) && (
                  <div className="tmv-actions">
                    {canOpen && (
                      <button
                        disabled={!!busy || !!edit}
                        aria-busy={busy === key}
                        onClick={() => run(node, false)}
                      >
                        打开会话
                      </button>
                    )}
                    {canRename && (
                      <button
                        disabled={!!busy || !!edit}
                        onClick={() => {
                          setNotice('')
                          setEdit({ id: key, name: title, original: title, owner })
                        }}
                      >
                        重命名
                      </button>
                    )}
                  </div>
                )}
              </div>
              {editing && (
                <form
                  className="tmv-actions"
                  onSubmit={(e) => {
                    e.preventDefault()
                    if (canRename && edit.name.trim() && edit.name.trim() !== title) run(node, true)
                  }}
                >
                  <input
                    autoFocus
                    aria-label="分支名称"
                    placeholder="分支名称（最多 120 字）"
                    maxLength={120}
                    disabled={!!busy}
                    value={edit.name}
                    onChange={(e) => setEdit({ ...edit, name: e.target.value })}
                  />
                  <button
                    type="submit"
                    aria-busy={busy === key}
                    disabled={
                      !!busy || !canRename || !edit.name.trim() || edit.name.trim() === title
                    }
                  >
                    {busy ? '保存中…' : '保存名称'}
                  </button>
                  <button type="button" disabled={!!busy} onClick={() => setEdit(null)}>
                    取消
                  </button>
                </form>
              )}
            </li>
          )
        })}
      </ul>
      {!issue && nodes.length === 1 && (
        <p className="tmv-muted">暂无已核验的分支关系。可从时间线创建分支，或手动选择会话对比。</p>
      )}
      {nodes.length > 1 && (
        <p className="tmv-muted">
          仅展示本插件已核验的关系。缺失或工作区归属不明的会话只保留位置。
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
    </section>
  )
}

export function Versions({ s, id, links }) {
  const tree = versionTree(s, id, links)
  return (
    <div className="tm-versions" key={id}>
      <style>{css}</style>
      <Tree s={s} id={id} tree={tree} />
      {tree.owner && <Comparison key={tree.owner} s={s} id={id} tree={tree} />}
    </div>
  )
}
