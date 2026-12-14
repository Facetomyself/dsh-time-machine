import React, { useRef, useState } from 'react'
import { editableText } from './library.js'

// Local editor only. No persistence and no implicit submission to any session.
export function Draft({ s, id, point, disabled }) {
  const ref = useRef(null),
    [content, set] = useState(''),
    [status, info] = useState(''),
    [loading, load] = useState(false)
  const open = async () => {
    info('')
    load(true)
    try {
      const text = await editableText(s.api, id, point, AbortSignal.timeout(15000))
      if (!ref.current) return
      set(text)
      ref.current.showModal()
    } catch {
      info('只支持单条纯文本用户输入，附件、多条输入或读取失败时不生成草稿。')
    } finally {
      load(false)
    }
  }
  return (
    <>
      <button disabled={disabled || loading} aria-busy={loading} onClick={open}>
        编辑为草稿
      </button>
      {!ref.current?.open && status && <p role="status">{status}</p>}
      <dialog
        ref={ref}
        className="tm-draft"
        aria-label="编辑为草稿"
        onCancel={(e) => e.preventDefault()}
        onClose={() => {
          set('')
          info('')
        }}
      >
        <h3>第 {point.turn} 轮 · 草稿副本</h3>
        <p>不会改动历史或自动发送。复制后自行选择目标会话。关闭将丢弃此临时草稿。</p>
        <textarea
          rows={9}
          aria-label="用户消息草稿"
          value={content}
          onChange={(e) => {
            set(e.target.value)
            info('')
          }}
        />
        {status && <p role="status">{status}</p>}
        <div className="tm-actions">
          <button onClick={() => ref.current.close()}>关闭并丢弃</button>
          <button
            disabled={!content.trim()}
            className="tm-primary"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(content)
                info('已复制草稿')
              } catch {
                info('请选中文本手动复制')
              }
            }}
          >
            复制草稿
          </button>
        </div>
      </dialog>
    </>
  )
}
