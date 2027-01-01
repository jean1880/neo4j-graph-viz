import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { after, before, beforeEach, test } from 'node:test'
import { createServer } from 'vite'

const HEADER_BYTES = 48
const CHECKSUM_AT = 12

let vite
let binary
let buffers
let store
let reply
let requested

/** Reads one stored server reply. */
const sample = (name) => readFileSync(new URL(`./data/${name}`, import.meta.url))

/** Copies a stored binary reply into its own ArrayBuffer. */
const bytesOf = (name) => Uint8Array.from(sample(name))

/** The JSON reply, with coordinates rounded to the 32 bits the server computed. */
function fromJson(dims) {
  const graph = JSON.parse(sample('graph.json').toString())
  for (const n of graph.nodes) {
    n.x = Math.fround(n.x)
    n.y = Math.fround(n.y)
    n.z = dims === 3 ? Math.fround(n.z) : 0
  }
  return graph
}

/** Writes the checksum that matches the current contents. */
function reseal(bytes) {
  const words = new Uint32Array(bytes.buffer)
  let hash = 0x811c9dc5
  words.forEach((word, i) => {
    if (i * 4 !== CHECKSUM_AT) hash = Math.imul(hash ^ word, 0x01000193)
  })
  words[CHECKSUM_AT / 4] = hash
  return bytes
}

/** Changes one word of a 2D reply and makes its checksum valid again. */
function withWord(index, value) {
  const bytes = bytesOf('graph-2d.bin')
  new Uint32Array(bytes.buffer)[index] = value
  return reseal(bytes)
}

/** Answers the next graph request with these bytes. */
function answer(body, type = 'application/octet-stream') {
  reply = () => new Response(body, { headers: { 'content-type': type } })
}

before(async () => {
  vite = await createServer({
    configFile: false,
    root: new URL('..', import.meta.url).pathname,
    logLevel: 'error',
    appType: 'custom',
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  })
  binary = await vite.ssrLoadModule('/src/graph/binary.ts')
  buffers = await vite.ssrLoadModule('/src/graph/buffers.ts')
  store = (await vite.ssrLoadModule('/src/composables/useGraph.ts')).useGraph()
  globalThis.window = globalThis
  console.info = () => {}
  globalThis.document = { baseURI: 'http://graph.example.com/' }
  globalThis.location = { origin: 'http://graph.example.com' }
  globalThis.fetch = async (url) => {
    requested = new URL(url)
    return reply()
  }
})

after(() => vite.close())

beforeEach(async () => {
  answer(bytesOf('graph-2d.bin'))
  await store.load()
  assert.equal(store.error.value, null)
})

for (const dims of [2, 3]) {
  test(`binary gives the same nodes, links and names as JSON in ${dims}D`, () => {
    assert.deepEqual(binary.decodeGraph(bytesOf(`graph-${dims}d.bin`).buffer), fromJson(dims))
  })

  test(`binary gives the same drawn positions, colours and sizes as JSON in ${dims}D`, () => {
    const build = ({ nodes, links }) => {
      for (const n of nodes) Object.assign(n, { r: 2 + Math.sqrt(n.deg), rw: 0 })
      return buffers.buildBuffers(nodes, links, (end) => end, dims)
    }
    const drawn = build(binary.decodeGraph(bytesOf(`graph-${dims}d.bin`).buffer))
    assert.equal(drawn.n, 3)
    assert.equal(drawn.m, 4)
    assert.deepEqual(drawn, build(fromJson(dims)))
  })
}

test('the page asks for binary and shows what it receives', () => {
  assert.equal(requested.searchParams.get('format'), 'binary')
  assert.equal(store.data.value.nodes.length, 3)
  assert.equal(store.data.value.links.length, 4)
})

test('a reply cut off at any length is refused', () => {
  const whole = bytesOf('graph-2d.bin')
  for (let size = 0; size < whole.length; size++) {
    assert.throws(() => binary.decodeGraph(whole.slice(0, size).buffer), /cut off/, `${size} bytes`)
  }
})

test('a reply with any one bit changed is refused', () => {
  const whole = bytesOf('graph-2d.bin')
  for (let bit = 0; bit < whole.length * 8; bit++) {
    const bytes = whole.slice()
    bytes[bit >> 3] ^= 1 << (bit & 7)
    assert.throws(() => binary.decodeGraph(bytes.buffer), Error, `bit ${bit}`)
  }
})

test('lengths and indices are refused even when the checksum is valid', () => {
  const body = HEADER_BYTES / 4
  const [nodes, links] = [3, 4]
  const labels = body + nodes * 3
  const ends = labels + nodes * 2
  const types = ends + links * 2
  const idLengths = types + links
  for (const [name, index, value, message] of [
    ['node count', 4, 0xffffffff, /lengths/],
    ['link count', 5, 5, /lengths/],
    ['dimensions', 6, 4, /lengths/],
    ['label', labels, 99, /label out of range/],
    ['group', labels + nodes, 99, /group out of range/],
    ['link end', ends, nodes, /relationship end out of range/],
    ['link type', types, 99, /relationship type out of range/],
    ['id length', idLengths, 6, /wrong length/],
  ]) {
    assert.throws(() => binary.decodeGraph(withWord(index, value).buffer), message, name)
  }
})

test('a failed load shows an error and leaves the graph on screen alone', async () => {
  const shown = store.data.value
  const whole = bytesOf('graph-2d.bin')
  for (const [body, type, message] of [
    [whole.slice(0, whole.length - 8), undefined, /cut off/],
    [withWord(1, 2), undefined, /reads graph format 1, but the server sent format 2/],
    [sample('graph.json'), 'application/json', /server is older than this page/],
    ['<html></html>', 'text/html', /sent text\/html instead of a graph/],
  ]) {
    answer(body, type)
    await store.load()
    assert.match(store.error.value, message)
    assert.equal(store.data.value, shown)
    assert.equal(store.loading.value, false)
  }
})
