import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { deflateRawSync } from 'node:zlib'
import { descriptor, extract, restoreFiles } from '../src/attachments.js'
import { fillDraft, preview } from '../src/rewind.js'
import { fake } from './fixture.mjs'

const data = Buffer.from('example bytes')
const block = {
  type: 'file',
  attachment: {
    name: '测试.zip',
    bytes: data.length,
    attachmentId: 'sha256:' + createHash('sha256').update(data).digest('hex'),
  },
}
const ref = descriptor(block)
const signal = () => AbortSignal.timeout(5000)
// Minimal test container. SHA-256 comes from the message, independently of ZIP fields.
function pack(entries) {
  const local = [],
    central = []
  let offset = 0
  for (const [path, raw, method = 8] of entries) {
    const name = Buffer.from(path),
      body = method === 8 ? deflateRawSync(raw) : raw
    const l = Buffer.alloc(30),
      c = Buffer.alloc(46)
    l.writeUInt32LE(0x04034b50)
    c.writeUInt32LE(0x02014b50)
    l.writeUInt16LE(method, 8)
    c.writeUInt16LE(method, 10)
    l.writeUInt16LE(name.length, 26)
    c.writeUInt16LE(name.length, 28)
    c.writeUInt32LE(body.length, 20)
    c.writeUInt32LE(raw.length, 24)
    c.writeUInt32LE(offset, 42)
    local.push(l, name, body)
    central.push(c, name)
    offset += l.length + name.length + body.length
  }
  const end = Buffer.alloc(22),
    table = Buffer.concat(central)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(table.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, table, end])
}
test('ZIP reader preserves exact bytes, names and duplicate occurrences, skipping unrelated members', async () => {
  for (const method of [0, 8]) {
    const zip = pack([
      ['session.jsonl', Buffer.from('unrelated')],
      [ref.path, data, method],
    ])
    const files = await extract(zip, [ref, ref], signal())
    assert.equal(files.length, 2)
    for (const file of files) {
      assert.equal(file.name, block.attachment.name)
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), data)
    }
  }
})
test('missing, truncated, ambiguous and corrupt attachments reject the whole selection', async () => {
  const zip = pack([[ref.path, data]])
  await assert.rejects(extract(zip, [ref, { ...ref, path: 'missing' }], signal()), /missingFile/)
  await assert.rejects(extract(zip.subarray(0, -1), [ref], signal()), /archiveInvalid/)
  await assert.rejects(
    extract(
      pack([
        [ref.path, data],
        [ref.path, data],
      ]),
      [ref],
      signal(),
    ),
    /archiveInvalid/,
  )
  await assert.rejects(
    extract(pack([[ref.path, Buffer.alloc(data.length)]]), [ref], signal()),
    /integrity/,
  )
  await assert.rejects(extract(zip, [{ ...ref, bytes: 0 }], signal()), /integrity/)
  await assert.rejects(extract(zip, [ref], AbortSignal.abort()))
})
test('reject unsupported descriptors, paths, and excessive fetches', async () => {
  for (const name of ['', '../file', 'dir\\file', '\u202efile', '..'])
    assert.throws(() => descriptor({ ...block, attachment: { ...block.attachment, name } }))
  assert.throws(() => descriptor({ ...block, type: 'image' }))
  await assert.rejects(restoreFiles('a', Array(33).fill(ref), signal()), /tooLarge/)
  await assert.rejects(
    restoreFiles('a', [{ ...ref, bytes: 65 * 1024 * 1024 }], signal()),
    /tooLarge/,
  )
})
test('attachment-only messages are eligible and preserve the draft order', async () => {
  const { s, journal } = fake()
  journal.a[1].data.source.rpcId = 'first'
  journal.a[1].data.content = [block, block]
  const plan = await preview(s, 'a', 'user', 'first', signal())
  assert.equal(plan.draft, '')
  assert.deepEqual(plan.files, [ref, ref])
  assert(!JSON.stringify(plan.source.log).includes('测试.zip'))
})
function composer() {
  const state = { phase: 'plain', draft: '', attachmentIds: [], occurrences: [], queue: [] }
  const created = [],
    released = []
  const conversation = {
    createDrafts(id, files) {
      assert.equal(id, 'target')
      const desc = { id: 'd' + created.length, file: files[0] }
      created.push(desc)
      return [desc]
    },
    releaseDraftAttachments(items) {
      released.push(...items)
    },
  }
  const input = {
    state: { getSnapshot: () => state },
    setDraft(text) {
      state.draft = text
    },
    addAttachments(ids) {
      state.attachmentIds = ids
      return true
    },
    removeAttachment(id) {
      state.attachmentIds = state.attachmentIds.filter((x) => x !== id)
    },
  }
  return { state, input, conversation, released, created }
}
test('native attachment registration preserves order and accepts an empty caption', () => {
  const f = composer()
  assert(fillDraft(f.input, '', ['a', 'b', 'a'], f.conversation, 'target'))
  assert.deepEqual(
    f.created.map((x) => x.file),
    ['a', 'b', 'a'],
  )
  assert.deepEqual(f.state.attachmentIds, ['d0', 'd1', 'd2'])
  assert.equal(f.released.length, 0)
})
test('failed admission cleans up and never falls back to text or overwrites a draft', () => {
  const f = composer()
  f.input.addAttachments = () => false
  assert(!fillDraft(f.input, 'caption', ['a'], f.conversation, 'target'))
  assert.equal(f.state.draft, '')
  assert.deepEqual(f.released, f.created)
  const g = composer()
  g.state.draft = 'mine'
  assert(!fillDraft(g.input, 'caption', ['a'], g.conversation, 'target'))
  assert.equal(g.created.length, 0)
  assert.equal(g.state.draft, 'mine')
  const h = composer()
  h.input.setDraft = () => {
    throw Error('busy')
  }
  assert(!fillDraft(h.input, 'caption', ['a', 'b'], h.conversation, 'target'))
  assert.deepEqual(h.state.attachmentIds, [])
  assert.deepEqual(h.released, h.created)
})
