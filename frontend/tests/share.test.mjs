import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const vite = await createServer({
  root: fileURLToPath(new URL('..', import.meta.url)),
  configFile: false,
  appType: 'custom',
  logLevel: 'error',
  optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
})
after(() => vite.close())
const { linksAt, mixedOrder, orderLinks, OVERVIEW_LINKS } =
  await vite.ssrLoadModule('/src/graph/share.ts')
const { buildBuffers, restyle } = await vite.ssrLoadModule('/src/graph/buffers.ts')
const { buildLayers } = await vite.ssrLoadModule('/src/graph/layers.ts')
const { fitView, INITIAL_VIEW, overviewZoom } = await vite.ssrLoadModule('/src/graph/camera.ts')

const NODES = 60_000
const DENSE = 50_000

/** Creates links among the first 50,000 nodes, and a chain through the last 10,000. */
function createLinks(dense) {
  const links = []
  let state = 1
  const pick = () => (state = (state * 48271) % 2147483647) % DENSE
  while (links.length < dense) links.push({ source: `n${pick()}`, target: `n${pick()}`, type: 'A' })
  for (let i = DENSE; i < NODES; i++) links.push({ source: `n${i - 1}`, target: `n${i}`, type: 'B' })
  return links
}

/** Creates nodes on a grid. */
function createNodes() {
  return Array.from({ length: NODES }, (_, i) => ({
    id: `n${i}`, name: `${i}`, nameLower: `${i}`, label: i % 2 ? 'odd' : 'even', group: '',
    deg: 2, r: 3, rw: 0, x: (i % 250) * 10, y: Math.floor(i / 250) * 10, z: 0,
  }))
}

/** Builds styled buffers for a graph. */
function createGraph(links, change = {}) {
  const nodes = createNodes()
  const state = {
    nodes, selectedGroup: '', hidden: new Set(), surviving: null, focusId: null, selectedId: null,
    focusNodeIds: new Set(), term: '', dimensions: 2, isolatedLabel: null, ...change,
  }
  const buf = buildBuffers(nodes, links, (end) => end, 2)
  restyle(buf, state)
  return { buf, state, nodes }
}

/** Lists the drawn links from one position to another as pairs of node numbers. */
function pairs(buf, from, to) {
  return Array.from({ length: to - from }, (_, i) => {
    const j = (from + i) * 2
    return `${buf.drawnEnds[j]}-${buf.drawnEnds[j + 1]}`
  })
}

/** Builds the layers of a graph and returns them by id. */
function layersOf(buf, linkCount, more = {}) {
  const noop = () => {}
  const params = { revision: 1, ring: [], dimensions: 2, linkThickness: 1, nodeSize: 1, onHover: noop, onClick: noop }
  const layers = buildLayers({ buf, linkCount, ...params, ...more })
  return Object.fromEntries(layers.map((layer) => [layer.id, layer.props]))
}

const many = createLinks(600_000)

test('a graph of today\'s size keeps every link, in the order it arrived, at every zoom', () => {
  const links = createLinks(170_000)
  const { buf } = createGraph(links, { focusId: 'n5', selectedId: 'n6' })
  assert.equal(buf.drawnLinks, 180_000)
  assert.deepEqual(buf.drawnEnds, buf.linkEnds)
  for (const zoom of [-12, 0, 12]) assert.equal(linksAt(buf.drawnLinks, buf.baseLinks, zoom, 0), 180_000)
  assert.equal(buf.pinned.count, 0)
  assert.deepEqual(Object.keys(layersOf(buf, 180_000)), ['links', 'nodes-2d', 'selection'])
})

test('a large graph draws a share in the overview, never fewer further in, and all of it close up', () => {
  const { buf } = createGraph(many)
  const count = (zoom) => linksAt(buf.drawnLinks, buf.baseLinks, zoom, -3)
  assert.equal(buf.drawnLinks, 610_000)
  assert.equal(count(-3), OVERVIEW_LINKS)
  assert.equal(count(-8), OVERVIEW_LINKS)
  let last = 0
  for (let zoom = -8; zoom < 3; zoom += 0.01) {
    assert.ok(count(zoom) >= last)
    last = count(zoom)
  }
  assert.equal(last, 610_000)
})

test('every node that has links keeps one in the overview', () => {
  const { buf } = createGraph(many)
  const linked = new Set(buf.linkEnds)
  const drawn = new Set(buf.drawnEnds.subarray(0, buf.baseLinks * 2))
  assert.equal(drawn.size, linked.size)
})

test('more linked nodes than the overview has room for still keep one link each', () => {
  const ends = Int32Array.from({ length: 2000 }, (_, i) => i % 1000)
  const mixed = () => Uint32Array.from({ length: 1000 }, (_, i) => i)
  const { order, base } = orderLinks(ends, new Uint8Array(1000).fill(1), mixed, 10)
  assert.equal(order.length, 1000)
  assert.equal(new Set(Array.from(order.subarray(0, base)).flatMap((j) => [ends[j * 2], ends[j * 2 + 1]])).size, 1000)
})

test('the overview takes its links evenly from a dense region', () => {
  const { buf } = createGraph(many)
  const quarters = [0, 0, 0, 0]
  for (let j = 0; j < buf.baseLinks; j++) {
    const s = buf.drawnEnds[j * 2]
    const t = buf.drawnEnds[j * 2 + 1]
    if (t < DENSE) quarters[Math.floor((s / DENSE) * 4)]++
  }
  const mean = quarters.reduce((a, b) => a + b) / 4
  for (const quarter of quarters) assert.ok(Math.abs(quarter / mean - 1) < 0.03, `${quarters}`)
})

test('the same links are drawn whatever order the server sent them in', () => {
  const reversed = [...many].reverse()
  const a = createGraph(many).buf
  const b = createGraph(reversed).buf
  const different = new Set(pairs(a, 0, OVERVIEW_LINKS))
  for (const pair of pairs(b, 0, OVERVIEW_LINKS)) different.delete(pair)
  assert.ok(different.size <= 2, `${different.size} differ`)
})

test('similar ids do not make similar hashes', () => {
  const ids = Array.from({ length: 1000 }, (_, i) => `n${i}`)
  const ends = Int32Array.from({ length: 2000 }, (_, i) => (i % 2 ? 0 : i / 2))
  const order = mixedOrder(ids, new Array(1000).fill('A'), ends)
  assert.deepEqual([...order].sort((a, b) => a - b), ids.map((_, i) => i))
  const early = order.subarray(0, 200).filter((j) => j < 500).length
  assert.ok(early > 70 && early < 130, `${early}`)
})

test('all links of the hovered and the selected node are in their own layer', () => {
  const { buf } = createGraph(many, { focusId: 'n5', selectedId: 'n60', focusNodeIds: new Set(['n5']) })
  const touching = many.filter((l) => ['n5', 'n60'].some((id) => l.source === id || l.target === id))
  const focused = many.filter((l) => l.source === 'n5' || l.target === 'n5')
  assert.equal(buf.pinned.count, touching.length)
  const alphas = Array.from({ length: buf.pinned.count }, (_, i) => buf.pinned.colour[i * 4 + 3])
  assert.equal(alphas.filter((alpha) => alpha > 200).length, focused.length)
  assert.ok(alphas.every((alpha) => alpha > 0))
  assert.equal(layersOf(buf, 10)['pinned-links'].data.length, touching.length)
})

test('a filter shares out only the links it leaves, and clearing it restores the picture', () => {
  const { buf, state } = createGraph(many)
  const before = pairs(buf, 0, buf.drawnLinks)
  restyle(buf, { ...state, surviving: new Set(Array.from({ length: 3000 }, (_, i) => `n${i}`)) })
  const inside = many.filter((l) => [l.source, l.target].every((id) => Number(id.slice(1)) < 3000))
  assert.ok(inside.length > 1000)
  assert.equal(linksAt(buf.drawnLinks, buf.baseLinks, -12, 0), inside.length)
  assert.equal(buf.linkSource[0], buf.positions[buf.drawnEnds[0] * 3])
  restyle(buf, state)
  assert.deepEqual(pairs(buf, 0, buf.drawnLinks), before)
})

test('a camera move uploads nothing, and a zoom changes only the number of links', () => {
  const { buf } = createGraph(many, { focusId: 'n5', focusNodeIds: new Set(['n5']) })
  const first = layersOf(buf, 1000)
  const moved = layersOf(buf, 1000)
  const zoomed = layersOf(buf, 2000)
  const restyled = layersOf(buf, 2000, { revision: 2 })
  for (const id of ['links', 'pinned-links', 'nodes-2d']) assert.equal(moved[id].data, first[id].data)
  assert.equal(zoomed.links.data.length, 2000)
  assert.equal(zoomed.links.data.attributes, first.links.data.attributes)
  for (const id of ['links', 'pinned-links', 'nodes-2d']) {
    assert.notEqual(restyled[id].data.attributes, first[id].data.attributes)
  }
})

test('the overview zoom is the one that frames the whole graph', () => {
  const bounds = { minX: -500, minY: -200, minZ: 0, maxX: 500, maxY: 200, maxZ: 0 }
  const framed = fitView({ ...INITIAL_VIEW, zoom: 5 }, bounds, 1120, 800)
  assert.equal(overviewZoom(bounds, 1120, 800), framed.zoom)
  assert.equal(framed.zoom, 0)
})
