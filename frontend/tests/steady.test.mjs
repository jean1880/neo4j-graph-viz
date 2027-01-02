import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { soon } from './deadline.js'

const MOVE_LIMIT = 0.001
const NEAR_LIMIT = 2

const vite = await createServer({
  root: fileURLToPath(new URL('..', import.meta.url)),
  configFile: false,
  appType: 'custom',
  logLevel: 'error',
  optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
})
after(() => vite.close())

const stored = new Map()

let readingMs = 0

/** Answers a database request with a result on a later turn. */
function answer(result, afterMs = 0) {
  const request = { result }
  setTimeout(() => request.onsuccess?.(), afterMs)
  return request
}

/** A database that holds one store in memory. */
const database = {
  close() {},
  transaction() {
    const transaction = {
      objectStore: () => ({
        get: (name) => answer(structuredClone(stored.get(name)), readingMs),
        put: (value, name) => {
          stored.set(name, structuredClone(value))
          setTimeout(() => transaction.oncomplete?.())
        },
      }),
    }
    return transaction
  },
}

let port
const messages = []
console.info = () => {}
globalThis.window = { matchMedia: () => ({ matches: true }) }
globalThis.indexedDB = { open: () => answer(database) }
globalThis.self = { postMessage: (data) => port.onmessage({ data }) }
await vite.ssrLoadModule('/src/graph/layout.worker.ts')
/** Hands messages to the real worker code in this process. */
globalThis.Worker = class {
  constructor() {
    port = this
  }
  postMessage(data) {
    if (data.type === 'start') messages.push({ ...data, positions: data.positions.slice() })
    self.onmessage({ data })
  }
  terminate() {}
}

const { decodeGraph } = await vite.ssrLoadModule('/src/graph/binary.ts')
const { buildBuffers } = await vite.ssrLoadModule('/src/graph/buffers.ts')
const { DEFAULT_SETTINGS } = await vite.ssrLoadModule('/src/graph/settings.ts')
const { createSimulation } = await vite.ssrLoadModule('/src/graph/simulation.ts')
const { useSearch } = await vite.ssrLoadModule('/src/composables/useSearch.ts')
const { findShelf, openShelf } = await vite.ssrLoadModule('/src/graph/steady.ts')
const { settleAround } = await vite.ssrLoadModule('/src/graph/around.ts')

const linkEnd = (end) => (typeof end === 'object' ? end.id : end)

/** Loads a stored reply of the server as the page does. */
async function load(name, dimensions, shelf, change = (graph) => graph) {
  const bytes = await readFile(new URL(`data/steady-${dimensions}d-${name}.bin`, import.meta.url))
  const { nodes, links } = change(decodeGraph(new Uint8Array(bytes).buffer))
  for (const node of nodes) {
    node.r = 2 + Math.sqrt(node.deg)
    node.z ??= 0
    Object.assign(node, { hx: node.x, hy: node.y, hz: node.z })
  }
  openShelf(shelf, nodes, await soon('the stored places', findShelf(shelf)))
  const { baseEdgeScale } = buildBuffers(nodes, links, linkEnd, dimensions, 1)
  return { nodes, links, dimensions, shelf, dist: baseEdgeScale }
}

/** Settles a graph from where its nodes are and returns the positions by id. */
async function settle({ dist, ...graph }, settings = DEFAULT_SETTINGS[graph.dimensions]) {
  const settled = new Promise((resolve) => {
    const simulation = createSimulation({ onTick() {}, onEnd: resolve }, linkEnd)
    simulation.start(graph, dist, settings)
  })
  await soon('a settle', settled)
  return new Map(graph.nodes.map(({ id, x, y, z }) => [id, [x, y, z]]))
}

/** Starts to settle a graph and stops at once. */
function interrupt({ dist, ...graph }) {
  const simulation = createSimulation({ onTick() {}, onEnd() {} }, linkEnd)
  simulation.start(graph, dist)
  simulation.stop()
}

/** Returns how many nodes the last settle kept in place. */
function kept() {
  return messages.at(-1).anchors?.fixed.reduce((sum, mark) => sum + mark, 0) ?? 0
}

/** Returns the distance between two positions. */
function apart(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
}

/** Returns the farthest that a node in both layouts moved, as a share of the size of the first. */
function moved(before, now) {
  const spans = [0, 1, 2].map((axis) => {
    const all = [...before.values()].map((at) => at[axis])
    return Math.max(...all) - Math.min(...all)
  })
  const moves = [...before].filter(([id]) => now.has(id)).map(([id, at]) => apart(at, now.get(id)))
  assert.ok(moves.length > 0)
  return Math.max(...moves) / Math.max(...spans)
}

/** Returns a graph without every tenth node. */
function thinned({ nodes, links }) {
  const left = nodes.filter((_, i) => i % 10 !== 3)
  const ids = new Set(left.map((node) => node.id))
  return { nodes: left, links: links.filter((l) => ids.has(l.source) && ids.has(l.target)) }
}

/** Returns a graph with three more nodes that are linked only to each other. */
function withGroup({ nodes, links }) {
  const more = [0, 1, 2].map((i) => ({ ...nodes[0], id: `new:${i}`, deg: 2, x: nodes[0].x + i }))
  const ring = more.map((node, i) => ({ source: node.id, target: more[(i + 1) % 3].id, type: 'L' }))
  return { nodes: [...nodes, ...more], links: [...links, ...ring] }
}

for (const dimensions of [2, 3]) {
  test(`what the user sees stays when nodes are added, without a graphics card, in ${dimensions}D`, async () => {
    assert.equal(globalThis.navigator?.gpu, undefined)
    const before = await settle(await load('before', dimensions, `add${dimensions}`))
    const graph = await load('after', dimensions, `add${dimensions}`)
    const now = await settle(graph)
    assert.equal(now.size, 1010)
    assert.ok(moved(before, now) <= MOVE_LIMIT, `moved ${moved(before, now)}`)

    const lengths = graph.links.map((l) => apart(now.get(l.source), now.get(l.target)))
    const usual = lengths.toSorted((a, b) => a - b)[lengths.length >> 1]
    for (const [id, at] of now) {
      assert.ok(at.every(Number.isFinite))
      if (before.has(id)) continue
      const near = graph.links.flatMap((l, j) => (l.source === id || l.target === id ? lengths[j] : []))
      assert.ok(Math.min(...near) < NEAR_LIMIT * usual, `${id} ${Math.min(...near) / usual}`)
    }
    assert.equal(new Set([...now.values()].map(String)).size, 1010)
  })

  test(`known nodes are in place at once, also with reduced motion, in ${dimensions}D`, async () => {
    const before = await settle(await load('before', dimensions, `once${dimensions}`))
    const { dist, ...graph } = await load('after', dimensions, `once${dimensions}`)
    const { nodes } = graph
    const places = () => new Map(nodes.map(({ id, x, y, z }) => [id, [x, y, z]]))
    const shown = []
    const settled = new Promise((resolve) => {
      const simulation = createSimulation({ onTick: () => shown.push(places()), onEnd: resolve }, linkEnd)
      simulation.start(graph, dist)
      assert.equal(shown.length, 1)
    })
    await soon('a settle', settled)
    assert.equal(shown.length, 1)
    assert.equal(moved(before, shown[0]), 0)
    const fresh = nodes.filter(({ id }) => !before.has(id))
    assert.equal(fresh.length, 10)
    assert.ok(fresh.some(({ id }) => apart(shown[0].get(id), places().get(id)) > 0))
  })

  test(`what the user sees stays when nodes are removed in ${dimensions}D`, async () => {
    const before = await settle(await load('before', dimensions, `remove${dimensions}`))
    const now = await settle(await load('before', dimensions, `remove${dimensions}`, thinned))
    assert.deepEqual([now.size, moved(before, now)], [900, 0])
  })

  test(`a new group linked only to itself gets a place in ${dimensions}D`, async () => {
    const before = await settle(await load('before', dimensions, `group${dimensions}`))
    const now = await settle(await load('before', dimensions, `group${dimensions}`, withGroup))
    assert.equal(moved(before, now), 0)
    const [a, b, c] = [0, 1, 2].map((i) => now.get(`new:${i}`))
    for (const far of [apart(a, b), apart(b, c), apart(c, a)]) assert.ok(far > 1 && far < 5000, `${far}`)
  })

  test(`a graph without a past starts as the server laid it out in ${dimensions}D`, async () => {
    const graph = await load('before', dimensions, `first${dimensions}`)
    const from = graph.nodes.flatMap(({ x, y, z }) => [x, y, z])
    await settle(graph)
    const { positions, anchors } = messages.at(-1)
    assert.equal(anchors, null)
    assert.deepEqual([...positions], from)
  })
}

test('the same picture comes back after many refreshes', async () => {
  const before = await settle(await load('before', 2, 'often'))
  let now
  for (let i = 0; i < 10; i++) now = await settle(await load(i % 2 ? 'after' : 'before', 2, 'often'))
  assert.equal(moved(before, now), 0)
})

test('a page opened later finds the positions of an earlier one', async () => {
  const before = await settle(await load('before', 2, 'reload'))
  await new Promise((resolve) => setTimeout(resolve, 20))
  const shelf = stored.get('reload')
  assert.equal(shelf.ids.length, 1000)
  stored.set('later', shelf)
  assert.ok(moved(before, await settle(await load('after', 2, 'later'))) <= MOVE_LIMIT)

  for (const damaged of [null, {}, { ...shelf, ids: [] }, { ...shelf, numbers: shelf.numbers.map(() => NaN) }]) {
    const name = `damaged ${stored.size}`
    stored.set(name, damaged)
    await settle(await load('before', 2, name))
    assert.equal(messages.at(-1).anchors, null)
  }
})

test('positions that could not be read in time are not overwritten', async () => {
  await settle(await load('before', 2, 'prompt'))
  await new Promise((resolve) => setTimeout(resolve, 20))
  const shelf = stored.get('prompt')
  stored.set('slow', { ...shelf, numbers: shelf.numbers.map((at, k) => (k % 6 < 3 ? at : at + 500)) })
  const kept = structuredClone(stored.get('slow'))
  readingMs = 1300
  try {
    for (const name of ['slow', 'slow and empty']) {
      await settle(await load('before', 2, name))
      assert.equal(messages.at(-1).anchors, null)
    }
    await new Promise((resolve) => setTimeout(resolve, 600))
  } finally {
    readingMs = 0
  }
  assert.deepEqual(stored.get('slow'), kept)
  assert.deepEqual(stored.get('slow and empty'), shelf)

  const again = await settle(await load('after', 2, 'slow'))
  assert.equal(messages.at(-1).anchors.fixed.reduce((sum, mark) => sum + mark, 0), 1000)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.ok(again.size === 1010)
  assert.deepEqual(stored.get('slow'), kept)
})

test('a refresh keeps what a slider made of the picture', async () => {
  const wide = { ...DEFAULT_SETTINGS[2], linkDistance: 1.5 }
  const graph = await load('before', 2, 'slider')
  const before = await settle(graph)
  const wider = await settle(graph, wide)
  assert.ok(moved(before, wider) > 0.01)
  assert.equal(moved(wider, await settle(await load('before', 2, 'slider'), wide)), 0)
  await settle(await load('before', 2, 'slider'))
  assert.equal(messages.at(-1).anchors, null)
})

test('the arrangement of a search result is not remembered', async () => {
  const before = await settle(await load('before', 2, 'search'))
  const { searchResult } = useSearch()
  const graph = await load('before', 2, 'search')
  searchResult.value = { visible: graph.nodes.slice(0, 50).map(({ id }) => ({ id, x: 0, y: 0 })) }
  await settle({ ...graph, nodes: graph.nodes.slice(0, 50), links: [] })
  assert.equal(messages.at(-1).anchors, null)
  searchResult.value = null
  for (const node of graph.nodes) Object.assign(node, { x: node.hx, y: node.hy, z: node.hz })
  assert.equal(moved(before, await settle(graph)), 0)
})

test('a graph is laid out whole when more than a quarter is new, also after an interruption', async () => {
  for (const [known, pinned] of [[749, 0], [750, 750]]) {
    const name = `${known} known`
    const graph = await load('before', 2, name)
    await settle({ ...graph, nodes: graph.nodes.slice(0, known) })
    interrupt(graph)
    assert.equal(kept(), pinned)
    await settle(graph)
    assert.equal(kept(), pinned)
  }
})

test('a known node that is alone goes back to its place', async () => {
  const before = await settle(await load('before', 2, 'alone'))
  const now = await settle(await load('before', 2, 'alone', ({ nodes }) => ({ nodes: nodes.slice(7, 8), links: [] })))
  const [[id, place]] = now
  assert.deepEqual(place, before.get(id))
})

test('a crowded settle can be stopped during a tick', () => {
  const count = 3000
  const positions = Float32Array.from({ length: count * 3 }, (_, k) => (k % 3 === 2 ? 0 : (k * 7919) % 101))
  const from = positions.slice()
  const forces = { charge: -50, linkDist: 200, linkStrength: 0.3, reach: 300 }
  const none = new Int32Array(0)
  const steps = settleAround(positions, new Float32Array(count).fill(1), none, new Uint8Array(count), 2, forces, [0.35])
  let pauses = 0
  while (!steps.next().done && positions.every((at, k) => at === from[k])) pauses++
  assert.ok(pauses > 1, `${pauses}`)
  assert.ok(positions.some((at, k) => at !== from[k]))
})

test('a stored past does not replace what settled while it was read', async () => {
  await settle(await load('before', 2, 'past'))
  await new Promise((resolve) => setTimeout(resolve, 20))
  const past = stored.get('past')
  const graph = await load('before', 2, 'overtaken')
  stored.set('overtaken', { ...past, numbers: past.numbers.map((at, k) => (k % 6 < 3 ? at : at + 500)) })
  readingMs = 800
  try {
    const reading = load('before', 2, 'overtaken')
    await new Promise((resolve) => setTimeout(resolve, 100))
    const now = await settle(graph)
    assert.equal(moved(now, await settle(await reading)), 0)
  } finally {
    readingMs = 0
  }
})

test('a result is remembered for its own graph after another one was opened', async () => {
  const flat = await load('before', 2, 'own 2D')
  await settle(await load('before', 3, 'own 3D'))
  const before = await settle(flat)
  const deep = await settle(await load('before', 3, 'own 3D'))
  assert.equal(kept(), 1000)
  assert.ok([...deep.values()].some(([, , z]) => z !== 0))
  assert.equal(moved(before, await settle(await load('before', 2, 'own 2D'))), 0)
  assert.equal(kept(), 1000)
})

test('a whole new layout is settled from scratch', async () => {
  await settle(await load('before', 2, 'renewed'))
  await settle(
    await load('before', 2, 'renewed', (graph) => {
      for (const node of graph.nodes) node.x = -node.x
      return graph
    }),
  )
  assert.equal(messages.at(-1).anchors, null)
})
