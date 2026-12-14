import { Problem } from './history.js'

const MiB = 1024 * 1024
const extensions = new Map([
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
  ['image/gif', 'gif'],
  ['image/webp', 'webp'],
])
function check(ok, code = 'archiveInvalid') {
  if (!ok) throw new Problem(code)
}

export function descriptor(block) {
  const { attachment: ref, type } = block
  check((type === 'file' || type === 'image') && ref, 'attachmentInvalid')
  const ext = type === 'image' ? extensions.get(ref?.mediaType) : null
  check(type === 'file' || ext, 'attachmentInvalid')
  const name = ref?.name ?? (ext ? `image.${ext}` : null)
  check(
    typeof name === 'string' &&
      name.length > 0 &&
      name.length <= 255 &&
      name !== '.' &&
      name !== '..' &&
      !/[\\/\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(name),
    'attachmentInvalid',
  )
  check(
    typeof ref.attachmentId === 'string' &&
      /^sha256:[0-9a-f]{64}$/.test(ref.attachmentId) &&
      Number.isSafeInteger(ref.bytes) &&
      ref.bytes >= 0,
    'attachmentInvalid',
  )
  const digest = ref.attachmentId.slice(7)
  return {
    name,
    bytes: ref.bytes,
    digest,
    media: ext ? ref.mediaType : 'application/octet-stream',
    path: ext
      ? `media/${ref.attachmentId}.${ext}`
      : `files/${digest.slice(0, 2)}/${digest}/${name}`,
  }
}

async function bounded(stream, max, signal) {
  const reader = stream.getReader(),
    parts = []
  let length = 0,
    done = false
  try {
    for (;;) {
      signal.throwIfAborted()
      const packet = await reader.read()
      if (packet.done) {
        done = true
        break
      }
      length += packet.value.length
      check(length <= max, 'tooLarge')
      parts.push(packet.value)
    }
    const bytes = new Uint8Array(length)
    let offset = 0
    for (const part of parts) {
      bytes.set(part, offset)
      offset += part.length
    }
    return bytes
  } finally {
    if (!done) await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

// DSH 0.2.2 exports a single-disk ZIP32 with no comment. Index the central
// directory only. Never inflate the log, unrelated members or nested files.
function members(bytes, wanted) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const u16 = (i) => view.getUint16(i, true),
    u32 = (i) => view.getUint32(i, true)
  const end = bytes.length - 22
  check(end >= 0 && u32(end) === 0x06054b50 && u32(end + 4) === 0 && u16(end + 20) === 0)
  const count = u16(end + 10),
    central = u32(end + 16)
  check(count === u16(end + 8) && count <= 10000 && central + u32(end + 12) === end)
  const decoder = new TextDecoder('utf-8', { fatal: true }),
    out = new Map()
  let p = central
  for (let i = 0; i < count; i++) {
    check(p + 46 <= end && u32(p) === 0x02014b50)
    const method = u16(p + 10),
      length = u32(p + 20),
      size = u32(p + 24),
      nameLength = u16(p + 28),
      local = u32(p + 42)
    const next = p + 46 + nameLength + u16(p + 30) + u16(p + 32)
    check(next <= end && nameLength <= 4096)
    const name = decoder.decode(bytes.subarray(p + 46, p + 46 + nameLength))
    if (wanted.has(name)) {
      check(!out.has(name) && !(u16(p + 8) & 1) && [0, 8].includes(method) && local + 30 <= central)
      check(
        u32(local) === 0x04034b50 &&
          u16(local + 8) === method &&
          u16(local + 6) === u16(p + 8) &&
          u16(local + 26) === nameLength,
      )
      const start = local + 30 + nameLength + u16(local + 28)
      check(
        start + length <= central &&
          decoder.decode(bytes.subarray(local + 30, local + 30 + nameLength)) === name,
      )
      out.set(name, { method, size, data: bytes.subarray(start, start + length) })
    }
    p = next
  }
  check(p === end)
  return out
}
export async function extract(bytes, refs, signal) {
  const index = members(bytes, new Set(refs.map((r) => r.path))),
    files = []
  for (const ref of refs) {
    signal.throwIfAborted()
    const member = index.get(ref.path)
    check(member, 'missingFile')
    check(member.size === ref.bytes, 'integrity')
    const data =
      member.method === 0
        ? member.data
        : await bounded(
            new Blob([member.data]).stream().pipeThrough(new DecompressionStream('deflate-raw')),
            ref.bytes,
            signal,
          )
    check(data.length === ref.bytes, 'integrity')
    const digest = await crypto.subtle.digest('SHA-256', data)
    check(
      Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('') ===
        ref.digest,
      'integrity',
    )
    files.push(new File([data], ref.name, { type: ref.media }))
  }
  signal.throwIfAborted()
  return files
}
export async function restoreFiles(id, refs, signal) {
  check(refs.length <= 32 && refs.reduce((n, r) => n + r.bytes, 0) <= 64 * MiB, 'tooLarge')
  const url = new URL('api/session.export', document.baseURI)
  check(url.origin === location.origin, 'exportFailed')
  url.searchParams.set('sessionId', id)
  url.searchParams.set('includeDescendants', 'false')
  const res = await fetch(url, {
    credentials: 'same-origin',
    mode: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    signal,
  })
  if (
    !res.ok ||
    res.headers.get('content-type')?.split(';')[0] !== 'application/zip' ||
    !res.body
  ) {
    await res.body?.cancel()
    throw new Problem('exportFailed')
  }
  const bytes = await bounded(res.body, 128 * MiB, signal)
  return extract(bytes, refs, signal)
}
