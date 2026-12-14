import { restoreFiles } from './attachments.js'
import React, {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useId,
  useSyncExternalStore,
} from 'react'
import { createPortal } from 'react-dom'
import { preview, fillDraft, userKey } from './rewind.js'
import { branch, startEmpty, verify } from './actions.js'
import { membership, endingLabel, supportedEnd, goalNotice } from './history.js'
import css from './rewind.css'

function Icon({ kind = 'clock', size = 16 }) {
  const paths = {
    clock: 'M3 5v5h5 M3.6 9a9 9 0 1 1 .8 8 M12 7.5V12l3.2 2',
    back: 'M9 5 3 11l6 6 M4 11h10a6 6 0 0 1 6 6v2',
    branch:
      'M6 8v8 M6 16c0-5 12-1 12-8 M6 8a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5 M18 8a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5 M6 21a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5',
    close: 'M6 6l12 12M6 18 18 6',
    file: 'M3 6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
    arrow: 'M5 12h14m-6-6 6 6-6 6',
  }
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[kind]} />
    </svg>
  )
}
function Return({ s, id, blank = false }) {
  const lib = useSyncExternalStore(s.library.subscribe, s.library.getSnapshot)
  const link = lib.links.find((l) => l.child === id) ?? s.recent.get(id)
  const subscribed = useSyncExternalStore(
    (cb) => s.sessions.list.subscribe(cb),
    () => s.sessions.list.getSnapshot().byId[id]?.blank,
  )
  const isEmpty = s.recent.get(id)?.empty === true && subscribed !== false
  const [note, setNote] = useState('')
  useEffect(() => {
    if (blank !== isEmpty) return
    const pending = s.drafts.get(id)
    if (!pending) return
    s.drafts.delete(id)
    clearTimeout(pending.timer)
    try {
      const scope = s.sessions.scope(id)
      const conversation = scope?.get('conversation')
      const input = conversation?.input.for(scope)
      if (fillDraft(input, pending.text, pending.files, conversation, id)) return
    } catch {}
    setNote('草稿未写入。请保留现有输入，返回原会话重试。')
  }, [id, s, blank, isEmpty])
  if (!link || blank !== isEmpty) return null
  const back = () => {
    const m = membership(s, link.parent)
    if (
      (m.issue && m.issue !== 'busy') ||
      m.group?.workspaceId !== membership(s, id).group?.workspaceId
    ) {
      setNote('原会话已归档或暂不可用。')
      return
    }
    try {
      s.ui.openSession(link.parent)
    } catch {
      setNote('无法打开原会话。')
    }
  }
  const button = (
    <span className="tmr-backwrap">
      <button
        type="button"
        className="tmr-back"
        title="返回原会话"
        aria-label="返回原会话"
        onClick={back}
      >
        <Icon kind="back" />
        <span>返回原会话</span>
      </button>
      {note && (
        <span role="status" className="tmr-note" onClick={() => setNote('')}>
          {note}
        </span>
      )}
    </span>
  )
  return blank ? createPortal(<div className="tmr-float">{button}</div>, document.body) : button
}
function Prompt({ s, id, side, anchor, close }) {
  const dialog = useRef(null),
    lock = useRef(false),
    life = useRef(null),
    title = useId()
  const [plan, show] = useState(null),
    [busy, work] = useState(false),
    [err, fail] = useState(''),
    [receipt, record] = useState(null)
  useLayoutEffect(() => {
    const el = dialog.current
    el.showModal()
    el.querySelector('[data-cancel]').focus()
    return () => el.close()
  }, [])
  useEffect(() => {
    const ac = new AbortController()
    life.current = ac
    preview(s, id, side, anchor, AbortSignal.any([ac.signal, AbortSignal.timeout(30000)]))
      .then((value) => {
        if (!ac.signal.aborted) show(value)
      })
      .catch((e) => {
        if (!ac.signal.aborted) fail(e.code || 'read')
      })
    return () => ac.abort()
  }, [id, side, anchor, s])
  const [withFiles, include] = useState(true),
    [reading, setReading] = useState(false)
  const taking = !!plan?.files?.length && withFiles
  const loading = !plan && !err
  const draft = side === 'user'
  const dismiss = () => {
    if (!lock.current || reading) {
      life.current?.abort()
      close()
    }
  }
  const run = async () => {
    if (lock.current || !plan) return
    lock.current = true
    work(true)
    fail('')
    const { source } = plan,
      ac = life.current,
      signal = AbortSignal.any([ac.signal, AbortSignal.timeout(45000)])
    try {
      let files = []
      if (taking) {
        setReading(true)
        try {
          files = await restoreFiles(id, plan.files, signal)
        } catch (e) {
          fail(s.errors[e.code] ? e.code : 'exportFailed')
          return
        } finally {
          setReading(false)
        }
        signal.throwIfAborted()
      }
      const result = receipt
        ? await verify(s, source, receipt.child, signal)
        : source.point
          ? await branch(s, source, signal)
          : await startEmpty(s, plan, signal)
      record(result)
      if (!result.verified) {
        fail('partial')
        return
      }
      const { child } = result
      if (source.point) s.library.link(id, child, source.point)
      if (s.recent.size >= 120) s.recent.delete(s.recent.keys().next().value)
      s.recent.set(child, { parent: id, empty: !source.point })
      if (ac.signal.aborted || signal.aborted) {
        fail('open')
        return
      }
      if (plan.draft || files.length) {
        const timer = setTimeout(() => s.drafts.delete(child), 15000)
        s.drafts.set(child, { text: plan.draft, files, timer })
      }
      try {
        await s.ui.openSession(child)
        close()
      } catch {
        s.drafts.delete(child)
        fail('open')
      }
    } catch (e) {
      fail(e.code || 'read')
    } finally {
      lock.current = false
      work(false)
    }
  }
  const message = Object.hasOwn(s.errors, err) ? s.errors[err] : s.errors.read
  const retryRead = [
    'archiveInvalid',
    'exportFailed',
    'integrity',
    'missingFile',
    'tooLarge',
  ].includes(err)
  const canVerify = receipt && !receipt.verified && plan?.source.point
  const later = plan?.later
  const stopped = plan && plan.anchor.reason !== 'completed'
  return createPortal(
    <dialog
      className="tmr-dialog"
      ref={dialog}
      aria-labelledby={title}
      onCancel={(e) => {
        e.preventDefault()
        dismiss()
      }}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="tmr-heading">
        <span className="tmr-emblem">
          <Icon size={20} />
        </span>
        <h2 id={title}>
          {draft ? '回到发送前？' : stopped ? '保留到这一轮？' : '从这条回复继续？'}
        </h2>
        <button
          type="button"
          aria-label="关闭"
          disabled={busy && !reading}
          onClick={dismiss}
          className="tmr-icon"
        >
          <Icon kind="close" />
        </button>
      </div>
      {loading && (
        <p className="tmr-loading" role="status">
          <i />
          正在核对回合与工作区…
        </p>
      )}
      {plan && (
        <>
          <div className="tmr-context">
            <div className="tmr-caption">
              <b>
                第 {plan.anchor.turn} 轮 · {endingLabel(plan.anchor.reason)}
              </b>
              <span>{plan.label}</span>
            </div>
            <div className="tmr-excerpt" dir="auto">
              {plan.anchor.text || (plan.anchor.human ? '附件或空文本' : '目标自动回合')}
            </div>
          </div>
          <div className="tmr-info">
            <Icon kind="branch" size={18} />
            <div>
              <strong>
                {draft
                  ? plan.source.point
                    ? `保留到第 ${plan.source.point.turn} 轮`
                    : '在同一工作区开启空白会话'
                  : `保留到第 ${plan.anchor.turn} 轮末尾`}
              </strong>
              <p>
                {draft
                  ? plan.source.point
                    ? '保留原对话，恢复草稿后由你决定是否发送。'
                    : '恢复首条消息的草稿，不继承历史、排队消息或目标，不自动发送。'
                  : stopped
                    ? `保留已有记录和实际结束状态，不自动重试或启动目标。${later ? `后续 ${later} 轮只留在原会话。` : ''}`
                    : later
                      ? `后续 ${later} 轮只留在原会话。`
                      : '新分支从当前回合末尾开始。'}
                {goalNotice(plan.source.log, plan.source.point)}
                {draft && later > 1 ? `本轮及之后共 ${later} 轮仍在原会话。` : ''}
              </p>
            </div>
          </div>
          <div className="tmr-info">
            <Icon kind="file" size={18} />
            <div>
              <strong>工作区文件保持不变</strong>
              {taking && (
                <p>确认后读取本站当前会话的完整导出包，在浏览器内核验附件，再交给新输入框上传。</p>
              )}
            </div>
          </div>
          {plan.files?.length > 0 && (
            <section className="tmr-files">
              <label>
                <input
                  type="checkbox"
                  checked={withFiles}
                  disabled={busy || !plan.draft.trim()}
                  onChange={(e) => {
                    include(e.target.checked)
                    if (retryRead) fail('')
                  }}
                />
                带回全部附件（{plan.files.length}）
              </label>
              <ul>
                {plan.files.map((file, i) => (
                  <li key={i}>
                    <Icon kind="file" />
                    <bdi>{file.name}</bdi>
                    <span>{file.bytes.toLocaleString()} B</span>
                  </li>
                ))}
              </ul>
              {!taking && <p role="status">仅回填文字，附件留在原会话。</p>}
            </section>
          )}
        </>
      )}
      {err && (
        <div role="alert" className="tmr-error">
          {message}
          {receipt && <code>{receipt.child}</code>}
        </div>
      )}
      <footer>
        <button type="button" disabled={busy && !reading} data-cancel="" onClick={dismiss}>
          {err ? '关闭预览' : '取消'}
        </button>
        {plan && (!err || canVerify || retryRead) && (
          <button
            type="button"
            className="tmr-primary"
            disabled={busy}
            aria-busy={busy}
            onClick={run}
          >
            {busy ? (
              <>
                <i />
                {reading ? '正在校验附件…' : '正在核验…'}
              </>
            ) : canVerify ? (
              '重新核对'
            ) : (
              <>
                {retryRead
                  ? '重试读取'
                  : draft
                    ? plan.files?.length
                      ? taking
                        ? '带附件回溯'
                        : '仅回填文字'
                      : '回溯并编辑'
                    : stopped
                      ? '创建并打开分支'
                      : '回溯并继续'}
                <Icon kind="arrow" />
              </>
            )}
          </button>
        )}
      </footer>
    </dialog>,
    document.body,
  )
}
function Action({ s, id, side, anchor }) {
  const marker = useRef(null),
    [bar, attach] = useState(null),
    [open, toggle] = useState(false)
  const user = side === 'user'
  useLayoutEffect(() => {
    if (user)
      attach(
        marker.current
          ?.closest('[data-slot="conversation.chat.user.before"]')
          ?.parentElement?.querySelector(':scope > [data-clock="start"]') ?? null,
      )
  }, [user, id, anchor])
  const button = (
    <button
      type="button"
      aria-label="回溯到此处"
      data-tmr={side}
      className="tmr-icon tmr-action"
      aria-description={user ? '回到这条消息发送前，带回草稿' : '保留这条回复，从这里继续'}
      aria-haspopup="dialog"
      onClick={(e) => {
        e.stopPropagation()
        toggle(true)
      }}
    >
      <Icon />
      <span className="tmr-tip" aria-hidden="true">
        回溯到此处
      </span>
    </button>
  )
  return (
    <>
      {user ? (
        <>
          <span hidden ref={marker} />
          {bar ? createPortal(button, bar) : null}
        </>
      ) : (
        button
      )}
      {open && <Prompt s={s} id={id} side={side} anchor={anchor} close={() => toggle(false)} />}
    </>
  )
}
function Tail({ s, id, anchor, reason }) {
  const [open, toggle] = useState(false)
  return (
    <div className="tmr-tail">
      <button
        type="button"
        className="tmr-back"
        aria-haspopup="dialog"
        onClick={() => toggle(true)}
      >
        <Icon size={16} />
        {endingLabel(reason)} · 从此轮末尾分支
      </button>
      {open && <Prompt s={s} id={id} side="tail" anchor={anchor} close={() => toggle(false)} />}
    </div>
  )
}
export function registerRewind(ctx, s, messages) {
  s.recent = new Map()
  s.drafts = new Map()
  s.errors = {
    ...messages,
    archiveInvalid: '导出包格式不完整或不受支持。请重试，未提交本次回溯。',
    missingFile: '导出包中缺少所选附件。请确认原会话中的附件是否可用。',
    integrity: '附件长度或内容校验失败，未带入草稿。',
    tooLarge: '超出限制：最多 32 个附件、合计 64 MiB，本会话导出包最多 128 MiB。',
    exportFailed: '无法读取本会话附件，请检查导出权限和连接后重试。',
    textOnly: '当前消息含多条输入、未支持的内容或读取不完整，无法安全回填。',
    attachmentInvalid: '附件信息不完整，无法核对原件。请在原会话检查附件。',
    partial: '已创建，但工作区或历史尚未核实。请先核对以下会话，不要重复创建。',
  }
  ctx.effect(() => {
    const style = document.createElement('style')
    style.textContent = css
    document.head.append(style)
    return () => {
      style.remove()
      for (const x of s.drafts.values()) clearTimeout(x.timer)
      s.drafts.clear()
    }
  })
  function slot(name, props, component) {
    ctx.slots.inject(name, () =>
      ctx.slots.register(
        { name, id: 'dsh-time-machine-rewind', inject: (sourceId) => ({ sourceId }), ...props },
        component,
      ),
    )
  }
  slot('conversation.chat.user.before', { select: userKey }, ({ matched, sourceId }) => (
    <Action key={matched} side="user" id={sourceId} s={s} anchor={matched} />
  ))
  slot('conversation.chat.assistant-actions', { order: 15 }, ({ messageId, sourceId }) => (
    <Action key={messageId} side="assistant" id={sourceId} s={s} anchor={messageId} />
  ))
  slot('conversation.chat.turnTail', { order: 25 }, ({ turn, sourceId }) => {
    const end = turn?.end,
      kind = end?.data?.reason?.kind
    if (
      turn?.status !== 'closed' ||
      !supportedEnd(kind) ||
      kind === 'completed' ||
      !Number.isSafeInteger(end.seq)
    )
      return null
    return (
      <Tail
        key={`${sourceId}:${end.seq}`}
        s={s}
        id={sourceId}
        anchor={`${turn.turn}:${end.seq}`}
        reason={kind}
      />
    )
  })
  slot('conversation.input.overlay', { order: 20 }, ({ sourceId }) => (
    <Return key={sourceId} s={s} id={sourceId} blank />
  ))
  slot('conversation.session.header.utilities', { order: 12 }, ({ sourceId }) => (
    <Return key={sourceId} s={s} id={sourceId} />
  ))
}
