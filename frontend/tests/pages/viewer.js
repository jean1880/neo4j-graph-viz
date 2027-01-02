import { createApp, nextTick } from 'vue'
import { configureGraphApi } from '/src/api.ts'
import GraphCanvas from '/src/components/GraphCanvas.vue'
import GraphViewer from '/src/components/GraphViewer.vue'
import { useGraph } from '/src/composables/useGraph.ts'
import { useLayoutSettings } from '/src/composables/useLayoutSettings.ts'
import { useSearch } from '/src/composables/useSearch.ts'
import { useViewMode } from '/src/composables/useViewMode.ts'
import { camera, filmed, fits, judge, letGo, look } from './frames.js'

const TWEEN_MS = 700
const QUIET_MS = 400
const SECOND_MS = 1100
const PATIENCE_MS = 60_000

const graph = useGraph()
const sliders = useLayoutSettings()
const search = useSearch()
const mode = useViewMode()

const realFetch = window.fetch.bind(window)
const RealWorker = window.Worker

let version = 'before'
let twoTables = false
let holdReplies = null
let holdEnds = false
let heldReplies = []
let heldEnds = []
let starts = []
let latest = null
let lastChange = 0
let app = null

/** Waits for a number of milliseconds. */
function pause(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Waits until a condition holds. */
async function until(what, holds) {
  const from = performance.now()
  while (!holds()) {
    if (performance.now() - from > PATIENCE_MS) throw new Error(`waited too long for ${what}`)
    await pause(5)
  }
}

/** Answers graph and search requests from stored replies, graphs of one mode only when told to, and refuses a new layout. */
window.fetch = async (input, init) => {
  const url = new URL(String(input), location.href)
  if (url.pathname.endsWith('api/search')) {
    const visible = graph.data.value.nodes.slice(0, 50).map(({ id }, i) => ({ id, x: i * 40, y: (i % 7) * 40 }))
    return new Response(JSON.stringify({ query: 'x', matches: [], visible, truncated: false, semantic: false }))
  }
  if (!url.pathname.endsWith('api/graph')) return realFetch(input, init)
  const dims = url.searchParams.get('dims')
  const reply = await realFetch(`/tests/data/steady-${dims}d-${version}.bin`)
  if (dims === String(holdReplies)) await new Promise((resolve) => heldReplies.push(resolve))
  init?.signal?.throwIfAborted()
  if (url.searchParams.get('layout') === 'new') {
    return new Response(null, { status: 429, headers: { 'retry-after': '30' } })
  }
  return twoTables ? splitReply(await reply.arrayBuffer()) : reply
}

/** Divides the nodes of a reply over two tables, named after the types of the first two nodes. */
function splitReply(buffer) {
  const words = new Uint32Array(buffer)
  const [nodes, , axes] = words.subarray(4)
  const labels = 12 + nodes * (axes + 1)
  for (let i = 0; i < nodes; i++) words[labels + nodes + i] = words[labels + (i % 2)]
  words[3] = words.reduce((hash, word, i) => (i === 3 ? hash : Math.imul(hash ^ word, 0x01000193)), 0x811c9dc5)
  return new Response(buffer, { headers: { 'content-type': 'application/octet-stream' } })
}

/** Passes messages on to the real worker, notes every start and keeps back results when told to. */
window.Worker = class {
  constructor(url, options) {
    this.real = new RealWorker(url, options)
    this.real.onmessage = (event) => {
      const pass = () => {
        lastChange = performance.now()
        if (event.data.type === 'end' && event.data.run === latest?.run) latest.done = true
        this.onmessage?.(event)
      }
      if (holdEnds && event.data.type === 'end') heldEnds.push(pass)
      else pass()
    }
  }
  postMessage(data, transfer) {
    lastChange = performance.now()
    if (data.type === 'start') {
      const { dimensions, anchors, run, positions } = data
      const fixed = anchors ? anchors.fixed.reduce((sum, mark) => sum + mark, 0) : 0
      latest = { dimensions, fixed, nodes: positions.length / 3, run, done: false }
      starts.push(latest)
    } else if (latest) latest.done = true
    this.real.postMessage(data, transfer)
  }
  terminate() {
    this.real.terminate()
  }
}

/** Waits until nothing is being loaded or settled any more. */
async function rest() {
  lastChange = performance.now()
  await until('rest', () => {
    const quiet = performance.now() - lastChange > QUIET_MS
    return quiet && !graph.loading.value && (latest === null || latest.done)
  })
}

/** Returns where every node is now, by id. */
function places() {
  return new Map(graph.data.value.nodes.map(({ id, x, y, z }) => [id, [x, y, z]]))
}

/** Returns the farthest that a node which is drawn now has moved from a place in an earlier picture. */
function moved(before) {
  const ways = graph.activeNodes.value
    .filter((node) => before.has(node.id) && graph.visible(node))
    .map((node) => Math.hypot(...[node.x, node.y, node.z].map((at, axis) => at - before.get(node.id)[axis])))
  return ways.length > 0 ? Math.max(...ways) : NaN
}

/** Lets the replies through that were held back. */
function releaseReplies() {
  holdReplies = null
  for (const pass of heldReplies.splice(0)) pass()
}

/** Lets the results through that were held back. */
function releaseEnds() {
  holdEnds = false
  for (const pass of heldEnds.splice(0)) pass()
}

const style = document.createElement('style')
style.textContent = '.absolute { position: absolute } .inset-0 { inset: 0 }'
document.head.append(style)

/** Shows the viewer's canvas in the page, or the whole viewer. */
function mount(component = GraphCanvas) {
  const element = document.createElement('div')
  element.style.cssText = 'position:fixed;inset:0'
  document.body.append(element)
  app = createApp(component)
  app.mount(element)
}

/** Takes the canvas off the page. */
function unmount() {
  app?.unmount()
  app = null
  document.body.replaceChildren()
}

/** Opens a canvas with a past of its own, lets the first graph settle and returns where its nodes ended up. */
async function open(name, { hide, split = false, dims = 2 } = {}) {
  releaseReplies()
  releaseEnds()
  unmount()
  await until('the last load', () => !graph.loading.value)
  version = 'before'
  mode.set(dims)
  sliders.reset()
  twoTables = split
  graph.showAllLabels()
  if (hide) graph.toggleLabel(hide)
  search.clearSearch()
  configureGraphApi({ baseUrl: `/${name}` })
  latest = null
  graph.data.value = { nodes: [], links: [], dimensions: dims, shelf: '' }
  mount()
  void graph.load()
  await until('a first graph', () => latest !== null && graph.data.value.nodes.length > 0)
  await rest()
  starts = []
  return places()
}

/** Brings in the graph with more nodes and stops just before its settle ends. */
async function interrupt() {
  version = 'after'
  holdEnds = true
  starts = []
  void graph.load({ refresh: true })
  await until('new nodes on the way', () => heldEnds.length > 0 && starts.length > 0)
}

/** Switches the mode, and back once that has settled; the graph of the new mode arrives late. */
async function switchMode() {
  const before = await open('switch')
  holdReplies = 3
  mode.set(3)
  await until('the request', () => heldReplies.length > 0)
  await pause(300)
  await rest0()
  const early = starts.length
  releaseReplies()
  await rest()
  const there = starts.map(({ dimensions }) => dimensions)
  version = 'after'
  mode.set(2)
  await rest()
  return { early, there, moved: moved(before), fixed: latest.fixed }
}

/** Waits until no settle is under way, whatever is being loaded. */
async function rest0() {
  await until('the settle', () => latest === null || latest.done)
}

/** Switches the mode right after a graph arrived and before its settle began. */
async function switchOnArrival() {
  const before = await open('arrival')
  holdReplies = 3
  const old = graph.data.value
  void graph.load({ refresh: true })
  await until('the graph', () => graph.data.value !== old)
  mode.set(3)
  await pause(300)
  await rest0()
  const early = starts.filter(({ dimensions }) => dimensions === 3).length
  releaseReplies()
  await rest()
  mode.set(2)
  await rest()
  return { early, moved: moved(before) }
}

/** Switches the mode twice while the first reply is still on its way. */
async function switchTwice() {
  const before = await open('twice')
  holdReplies = 3
  mode.set(3)
  await until('the request', () => heldReplies.length > 0)
  mode.set(2)
  await pause(300)
  releaseReplies()
  await rest()
  return { moved: moved(before), flat: graph.data.value.nodes.every(({ z }) => z === 0), dimensions: latest.dimensions }
}

/** Switches the mode while new nodes settle, and back. */
async function switchDuringSettle() {
  const before = await open('midway')
  await interrupt()
  mode.set(3)
  await nextTick()
  releaseEnds()
  await rest()
  mode.set(2)
  await rest()
  return { moved: moved(before), fixed: latest.fixed }
}

/** Hides and shows types while new nodes settle and when all is at rest, and refreshes after that. */
async function hideDuringSettle() {
  const before = await open('hide')
  await interrupt()
  starts = []
  graph.toggleLabel('Service')
  await pause(300)
  releaseEnds()
  await rest()
  const hidden = moved(before)
  graph.toggleLabel('Service')
  graph.soloLabel('Host')
  await rest()
  graph.showAllLabels()
  await rest()
  const found = { started: starts.length, hidden, shown: moved(before) }
  const now = places()
  void graph.load({ refresh: true })
  await rest()
  return { ...found, later: moved(now), fixed: latest.fixed }
}

/** Shows a type that was hidden when the first graph came. */
async function showLater() {
  const before = await open('later', { hide: 'Service' })
  const { nodes } = latest
  graph.toggleLabel('Service')
  await rest()
  return { nodes, started: starts.length, moved: moved(before) }
}

/** Chooses another table while new nodes settle, and then each of the two again. */
async function chooseTables() {
  const first = await open('tables', { split: true })
  const [here, there] = graph.availableGroups.value
  await interrupt()
  graph.setGroup(there)
  await nextTick()
  releaseEnds()
  await rest()
  const second = places()
  const found = { fresh: [latest.nodes, latest.fixed] }
  graph.setGroup(here)
  await rest()
  Object.assign(found, { back: [latest.nodes, latest.fixed], first: moved(first) })
  graph.setGroup(there)
  await rest()
  return { ...found, again: [latest.nodes, latest.fixed], second: moved(second) }
}

/** Refreshes while new nodes settle. */
async function refreshDuringSettle() {
  const before = await open('refresh')
  await interrupt()
  const old = graph.data.value
  void graph.load({ refresh: true })
  await until('the graph', () => graph.data.value !== old)
  await nextTick()
  releaseEnds()
  await rest()
  return { moved: moved(before), fixed: latest.fixed, nodes: latest.nodes }
}

/** Searches while new nodes settle, and clears the search. */
async function searchDuringSettle() {
  const before = await open('search')
  await interrupt()
  search.query.value = 'x'
  await until('the search', () => search.searchResult.value !== null)
  await nextTick()
  releaseEnds()
  await rest()
  search.clearSearch()
  await rest()
  return { moved: moved(before), fixed: latest.fixed }
}

/** Takes the canvas off the page and shows it again, as a host does when its user comes back. */
async function comeBack() {
  const before = await open('back')
  unmount()
  mount()
  await rest()
  const alone = moved(before)
  void graph.load()
  await rest()
  return { alone, moved: moved(before), loose: starts.filter(({ fixed }) => fixed === 0).length }
}

/** Moves a slider while new nodes settle. */
async function slideDuringSettle() {
  const before = await open('slide')
  await interrupt()
  sliders.set('linkDistance', 2)
  await pause(300)
  releaseEnds()
  await rest()
  const wide = places()
  const found = { moved: moved(before), fixed: latest.fixed }
  void graph.load({ refresh: true })
  await rest()
  return { ...found, later: moved(wide) }
}

/** Waits until a camera move has had its time and its last picture is drawn. */
async function still() {
  await pause(TWEEN_MS)
  await new Promise((resolve) => requestAnimationFrame(resolve))
}

/** Waits until nothing settles any more and the camera has come to rest. */
async function calm() {
  await rest()
  await still()
}

/** Films the viewer until it is calm again after something was done to it. */
function film(act) {
  return filmed(graph, async () => {
    act()
    await calm()
  })
}

/** Refreshes with new nodes at the fitted view, and again from a view the user chose. */
async function refreshInPlace(dims) {
  await open(`still${dims}`, { dims })
  await still()
  const before = places()
  const overview = camera()
  version = 'after'
  const fitted = judge(await film(() => graph.load({ refresh: true })), before, overview)
  look({ target: [40, -30, dims === 3 ? 20 : 0], zoom: 1.5, rotationX: 10, rotationOrbit: 70 })
  await calm()
  const pose = camera()
  const chosen = judge(await film(() => graph.load({ refresh: true })), places(), pose)
  return { fitted, chosen, kept: camera() === pose, nodes: graph.data.value.nodes.length }
}

/** Visits the other mode for the first time, and then each mode again, with a view of its own in both. */
async function roundTrip() {
  const flat = await open('trip')
  look({ target: [40, -30, 0], zoom: 1.5 })
  await calm()
  const flatPose = camera()
  holdReplies = 3
  const waiting = await filmed(graph, async () => {
    mode.set(3)
    await until('the request', () => heldReplies.length > 0)
    graph.setHover([...flat.keys()][0])
    await still()
    graph.setHover(null)
  })
  const arrived = (await film(releaseReplies)).filter(({ dimensions }) => dimensions === 3)
  const homes = new Map(graph.data.value.nodes.map(({ id, hx, hy, hz }) => [id, [hx, hy, hz]]))
  const first = { waiting: judge(waiting, flat, flatPose), fits: [fits(arrived[0], homes), fits(arrived.at(-1))] }

  look({ target: [10, 20, 30], zoom: 0.5, rotationX: 10, rotationOrbit: 70 })
  await calm()
  const deep = places()
  const deepPose = camera()
  const visits = {}
  for (const [name, dims, spots, pose] of [['back', 2, flat, flatPose], ['again', 3, deep, deepPose]]) {
    const frames = (await film(() => mode.set(dims))).filter(({ dimensions }) => dimensions === dims)
    visits[name] = { ...judge(frames, spots, pose), kept: camera() === pose }
  }
  return { first, ...visits }
}

/** Brings in a graph this page knows nothing about, first with the camera free and then with a hand on it. */
async function unknownGraph() {
  await open('known')
  look({ target: [40, -30, 0], zoom: 1.5 })
  await calm()
  configureGraphApi({ baseUrl: '/unknown' })
  const old = graph.data.value
  const frames = (await film(() => graph.load())).filter(({ whole }) => whole)
  const free = { changed: graph.data.value !== old, fits: fits(frames.at(-1)) }
  configureGraphApi({ baseUrl: '/stranger' })
  look({ target: [40, -30, 0], zoom: 1.5 }, { hold: true })
  await still()
  const pose = camera()
  const held = judge(await film(() => graph.load()), new Map(), pose)
  const kept = camera() === pose
  letGo()
  return { free, cameras: held.cameras, kept }
}

/** Refreshes while a search is shown, and clears the search after that. */
async function searchInPlace() {
  const before = await open('found')
  search.query.value = 'x'
  await until('the search', () => search.searchResult.value !== null)
  await calm()
  const spots = new Map([...places()].slice(0, 50))
  const pose = camera()
  version = 'after'
  const refreshed = judge(await film(() => graph.load({ refresh: true })), spots, pose)
  const { strayed } = judge(await film(() => search.clearSearch()), before, pose)
  return { refreshed, strayed }
}

/** Refreshes while everything is still on its way to new places. */
async function refreshUnfinished() {
  await open('unfinished')
  await still()
  holdEnds = true
  sliders.set('linkDistance', 2)
  await until('the last step', () => heldEnds.length > 0)
  await still()
  const midway = places()
  const pose = camera()
  version = 'after'
  const old = graph.data.value
  const frames = await filmed(graph, async () => {
    void graph.load({ refresh: true })
    await until('the graph', () => graph.data.value !== old)
    await still()
  })
  releaseEnds()
  await calm()
  const first = frames.find(({ at }) => at.size > midway.size)
  return { strayed: judge([first], midway, pose).strayed, kept: first.camera === pose, fixed: latest.fixed }
}

/** Chooses a table that the page knows, after a refresh that came while another was shown. */
async function tableInPlace() {
  await open('shelves', { split: true })
  const [here, there] = graph.availableGroups.value
  const before = new Map([...places()].filter(([id]) => graph.nodeById.value.get(id).group === here))
  graph.setGroup(there)
  await calm()
  void graph.load({ refresh: true })
  await calm()
  const frames = await film(() => graph.setGroup(here))
  return { strayed: judge(frames, before, camera()).strayed, fits: [fits(frames[0]), fits(frames.at(-1))] }
}

/** Loads the same graph from another source, and tells whether its first picture is fitted and has every node where the server put it. */
async function changeSource(name) {
  configureGraphApi({ baseUrl: `/${name}` })
  const old = graph.data.value
  const frames = await filmed(graph, async () => {
    void graph.load()
    await until('the graph', () => graph.data.value !== old)
    await still()
  })
  const { nodes, shelf } = graph.data.value
  const homes = new Map(nodes.map(({ id, hx, hy, hz }) => [id, [hx, hy, hz]]))
  const first = frames.find((frame) => frame.shelf === shelf)
  return { strayed: judge([first], homes, first.camera).strayed, fits: fits(first) }
}

/** Goes to another source with a view of its own, while everything is on its way to new places and while a search is shown. */
async function otherSource() {
  await open('ours')
  holdEnds = true
  sliders.set('linkDistance', 2)
  await until('the last step', () => heldEnds.length > 0)
  look({ target: [40, -30, 0], zoom: 1.5 })
  await still()
  const settling = await changeSource('theirs')

  await open('ours-found')
  search.query.value = 'x'
  await until('the search', () => search.searchResult.value !== null)
  await calm()
  look({ target: [40, -30, 0], zoom: 1.5 })
  await calm()
  return { settling, searching: await changeSource('theirs-found') }
}

/** Closes the viewer while it counts down to the next new layout, and while it waits for the answer about one. */
async function closeDuringWait() {
  await open('wait')
  unmount()
  mount(GraphViewer)
  await rest()
  await graph.load({ newLayout: true })
  const counting = graph.layoutWait.value
  unmount()
  const closed = graph.layoutWait.value
  await pause(SECOND_MS)
  const later = graph.layoutWait.value
  mount(GraphViewer)
  await rest()
  holdReplies = 2
  const asked = graph.load({ newLayout: true })
  await until('the request', () => heldReplies.length > 0)
  unmount()
  releaseReplies()
  await asked
  return { counting, closed, later, refused: graph.layoutWait.value }
}

const SCENARIOS = {
  flatRefresh: () => refreshInPlace(2),
  deepRefresh: () => refreshInPlace(3),
  roundTrip,
  unknownGraph,
  searchInPlace,
  refreshUnfinished,
  tableInPlace,
  otherSource,
  closeDuringWait,
  switchMode,
  switchOnArrival,
  switchTwice,
  switchDuringSettle,
  hideDuringSettle,
  showLater,
  chooseTables,
  refreshDuringSettle,
  searchDuringSettle,
  comeBack,
  slideDuringSettle,
}

/** Plays the scenarios the test asks for and posts what each one found. */
async function main() {
  const post = (body) => realFetch('/result', { method: 'POST', body: JSON.stringify(body) })
  const errors = []
  window.addEventListener('error', ({ message }) => errors.push(message))
  window.addEventListener('unhandledrejection', ({ reason }) => errors.push(String(reason)))
  const results = {}
  for (const name of await (await realFetch('/jobs')).json()) {
    try {
      results[name] = await SCENARIOS[name]()
    } catch (err) {
      results[name] = { error: String(err?.stack ?? err), starts, loadError: graph.error.value }
    }
  }
  unmount()
  await post({ results, errors })
}

main()
