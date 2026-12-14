import React, { useState, useRef } from 'react'
import { saveCommand, nextCommand, receiptOf } from './files.js'

function Command({ value }) {
  const [hint, setHint] = useState('复制命令')
  if (!value) return null
  return (
    <div className="tm-command">
      <code>{value}</code>
      <button
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value)
            setHint('已复制')
          } catch {
            setHint('请手动复制')
          }
        }}
      >
        {hint}
      </button>
    </div>
  )
}
export function Files({ id, point, files, s }) {
  const [input, setInput] = useState(''),
    [auto, setAuto] = useState(false),
    [receipt, setReceipt] = useState(null),
    [selected, setSelected] = useState([]),
    [alert, setAlert] = useState(''),
    [confirmed, confirm] = useState(false)
  const generation = useRef(0)
  if (!point) return <p>先在时间线选择一个已结束的回合。</p>
  let save, command
  try {
    save = saveCommand(id, point.turn, input, auto)
  } catch {}
  if (receipt && selected.length) command = nextCommand(receipt, selected)
  const restore = command?.startsWith('dsh-time-snapshot restore')
  const links = files.filter((x) => x.id === id && x.turn === point.turn)
  const pick = async (e) => {
    const request = ++generation.current
    const file = e.target.files?.[0]
    e.target.value = ''
    setAlert('')
    confirm(false)
    setReceipt(null)
    try {
      if (!file || file.size > 20 * 1024 * 1024) throw Error()
      const r = await receiptOf(JSON.parse(await file.text()), id, point.turn)
      if (request !== generation.current) return
      setReceipt(r)
      setSelected(r.files.map((f) => f.path))
      if (!s.library.file(id, point.turn, r.id)) setAlert('快照索引未保存，请检查浏览器存储权限。')
    } catch {
      if (request === generation.current)
        setAlert('回执无效，或不是此会话与回合的保存 / 差异回执。')
    }
  }
  return (
    <section className="tm-files">
      <h3>文件检查点 · 第 {point.turn} 轮</h3>
      <p>
        在项目根目录执行本地命令。回合是关联标签，保存的是执行命令时的文件，不会重建过去的文件。
      </p>
      <details open={!receipt}>
        <summary>建立检查点</summary>
        <label>
          相对路径，每行一个文本文件
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            rows={3}
            placeholder="src/main.js"
          />
        </label>
        <label>
          <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} />{' '}
          监听变动并自动保存（前台，最多 20 份）
        </label>
        {input && !save && <p role="alert">请检查相对路径和会话 ID。最多选 32 个文件。</p>}
        <Command key={save} value={save} />
      </details>
      {links.map((l) => (
        <div key={l.snapshot} className="tm-row">
          <code>{l.snapshot}</code>
          <button onClick={() => s.library.unlinkFile(l.snapshot)}>移除本地关联</button>
        </div>
      ))}
      {!links.length && (
        <p className="tm-dim">本浏览器没有关联的快照。用 dsh-time-snapshot list 查询本地存储。</p>
      )}
      <label>
        导入本地保存或差异回执（JSON）
        <input type="file" accept=".json,application/json" onChange={pick} />
      </label>
      <p className="tm-dim">
        只导入自己核实过的回执。差异只在本页显示，不上传或写入浏览器存储。终端工具会再次核对当前文件。
      </p>
      {alert && <p role="alert">{alert}</p>}
      {receipt && (
        <>
          <h4>{receipt.preview ? '预览：当前 → 快照' : '选择要对比的文件'}</h4>
          <p>Git 基线：{receipt.head?.slice(0, 12) || '无'}</p>
          {receipt.files.map((f) => (
            <div key={f.path} className="tm-file">
              <label>
                <input
                  type="checkbox"
                  checked={selected.includes(f.path)}
                  onChange={(e) => {
                    confirm(false)
                    setSelected(
                      e.target.checked
                        ? [...selected, f.path]
                        : selected.filter((x) => x !== f.path),
                    )
                  }}
                />
                {f.path} {receipt.preview && (f.changed ? ' · 有差异' : ' · 相同')}
              </label>
              {f.diff && <pre>{f.diff}</pre>}
            </div>
          ))}
          {restore && (
            <label>
              <input
                type="checkbox"
                checked={confirmed}
                onChange={(e) => confirm(e.target.checked)}
              />{' '}
              已核对差异，显示替换所选文件的命令。执行前将自动备份。
            </label>
          )}
          {(!restore || confirmed) && <Command key={command} value={command} />}
          {command === '' && <p>选中文件与快照一致，无需替换。</p>}
          {command && !restore && (
            <p>
              执行后将完整输出保存为私有 JSON 文件，再从上方导入查看差异。选择变化时需要重新预览。
            </p>
          )}
        </>
      )}
    </section>
  )
}
