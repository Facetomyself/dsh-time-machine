const hex = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const safePath = (p) =>
  typeof p === 'string' &&
  p.length <= 512 &&
  !p.includes('..') &&
  p.split('/').every((x) => /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(x))
const valid = (ok) => {
  if (!ok) throw Error('invalid')
}
export function pathsOf(text) {
  const files = text
    .split('\n')
    .map((p) => p.trim())
    .filter(Boolean)
  valid(
    files.length > 0 &&
      files.length <= 32 &&
      files.every(safePath) &&
      new Set(files).size === files.length,
  )
  return files
}
export function saveCommand(id, turn, text, auto = false) {
  valid(
    typeof id === 'string' &&
      /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id) &&
      Number.isSafeInteger(turn) &&
      turn > 0,
  )
  return `${auto ? 'dsh-time-watch' : 'dsh-time-snapshot save'} --session ${id} --turn ${turn} -- ${pathsOf(text).join(' ')}`
}
export async function receiptOf(x, id, turn) {
  valid(
    x?.session === id &&
      x.turn === turn &&
      hex(x.id) &&
      Array.isArray(x.files) &&
      x.files.length > 0 &&
      x.files.length <= 32,
  )
  valid(x.preview === undefined || hex(x.preview))
  const files = x.files.map((f) => {
    valid(safePath(f?.path))
    if (x.preview) {
      valid(
        typeof f.changed === 'boolean' &&
          typeof f.diff === 'string' &&
          hex(f.current?.sha256) &&
          hex(f.saved?.sha256),
      )
      valid(f.changed === (f.current.sha256 !== f.saved.sha256) && f.changed === !!f.diff)
      return { path: f.path, changed: f.changed, diff: f.diff }
    }
    valid(hex(f.sha256))
    return { path: f.path }
  })
  valid(new Set(files.map((f) => f.path)).size === files.length)
  if (x.preview) {
    valid(
      hex(x.basis) &&
        (x.head === null ||
          (typeof x.head === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(x.head))),
    )
    const records = x.files.map((f) => {
      valid(
        Number.isSafeInteger(f.current.bytes) &&
          Number.isSafeInteger(f.saved.bytes) &&
          f.current.bytes >= 0 &&
          f.saved.bytes >= 0,
      )
      return [
        f.path,
        f.changed,
        f.current.bytes,
        f.current.sha256,
        f.saved.bytes,
        f.saved.sha256,
        f.diff,
      ]
    })
    const text = JSON.stringify([x.basis, x.id, x.session, x.turn, x.head, records])
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
    valid(
      Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('') ===
        x.preview,
    )
  }
  return {
    id: x.id,
    files,
    preview: x.preview,
    head: typeof x.head === 'string' && /^[a-f0-9]{40,64}$/.test(x.head) ? x.head : null,
  }
}
export function nextCommand(receipt, selected) {
  valid(hex(receipt?.id) && Array.isArray(selected) && selected.length && selected.every(safePath))
  const paths = new Set(receipt.files.map((f) => f.path))
  valid(selected.every((p) => paths.has(p)) && new Set(selected).size === selected.length)
  if (receipt.preview && paths.size === selected.length) {
    valid(hex(receipt.preview))
    if (!receipt.files.some((f) => f.changed)) return ''
    return `dsh-time-snapshot restore ${receipt.id} --expect ${receipt.preview} -- ${selected.join(' ')}`
  }
  return `dsh-time-snapshot diff ${receipt.id} -- ${selected.join(' ')}`
}
