import { GpuLayout } from '/src/graph/gpu/gpuLayout.ts'

const ALPHA = 0.35
const DECAY = 0.6
const COLLIDE = 0.5

/** Returns a repeatable generator of numbers from 0 to 1. */
function generator(seed) {
  let state = seed
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 2 ** 32
  }
}

/** Builds a graph spread over a square, or with nine nodes in ten packed into six places. */
export function makeGraph(n, clustered) {
  const random = generator(7)
  const positions = new Float32Array(n * 3)
  const radii = new Float32Array(n)
  const links = new Int32Array(n * 6)
  for (let i = 0; i < n; i++) {
    const packed = clustered && random() < 0.9
    const place = Math.floor(random() * 6)
    const angle = random() * 2 * Math.PI
    const away = 4 * Math.sqrt(-2 * Math.log(1 - random()))
    positions[i * 3] = packed ? 600 * Math.cos(place) + away * Math.cos(angle) : (random() - 0.5) * 2000
    positions[i * 3 + 1] = packed ? 600 * Math.sin(place) + away * Math.sin(angle) : (random() - 0.5) * 2000
    radii[i] = random() < 0.01 ? 24 : 3 + random() * 5
  }
  for (let e = 0; e < n * 3; e++) {
    links[e * 2] = e % n
    links[e * 2 + 1] = Math.floor(random() * n)
  }
  return {
    positions,
    radii,
    links,
    dimensions: 2,
    dist: 40,
    charge: -(40 * 40) / 30,
    linkDist: 40,
    linkStrength: 0.3,
    centre: 0.01,
    distanceMax: 480,
  }
}

/** Computes the force on one node from every other node and from its links. */
function exactForce(graph, degree, i) {
  const { positions: p, radii, links } = graph
  const x = p[i * 3]
  const y = p[i * 3 + 1]
  let fx = -x * graph.centre * ALPHA
  let fy = -y * graph.centre * ALPHA
  for (let j = 0; j < radii.length; j++) {
    if (j === i) continue
    const dx = x - p[j * 3]
    const dy = y - p[j * 3 + 1]
    const l2 = dx * dx + dy * dy
    if (l2 < 1e-6) continue
    let push = l2 < graph.distanceMax ** 2 ? -(graph.charge * ALPHA) / l2 : 0
    const reach = radii[i] + radii[j]
    if (l2 < reach * reach) push += (reach / Math.sqrt(l2) - 1) * COLLIDE
    fx += dx * push
    fy += dy * push
  }
  for (let e = 0; e < links.length; e += 2) {
    for (const [mine, other] of [[links[e], links[e + 1]], [links[e + 1], links[e]]]) {
      if (mine !== i) continue
      const dx = p[other * 3] - x
      const dy = p[other * 3 + 1] - y
      const l = Math.max(Math.hypot(dx, dy), 1e-6)
      const share = degree[other] / (degree[mine] + degree[other])
      const pull = ((l - graph.linkDist) / l) * ALPHA * graph.linkStrength * share
      fx += dx * pull
      fy += dy * pull
    }
  }
  return [fx, fy]
}

/** Returns the errors of one tick's forces on sampled nodes, as shares of the root mean square force. */
async function compareForces(gpu, { nodes, clustered, exact, firstStep }) {
  const graph = makeGraph(nodes, clustered)
  const degree = new Uint32Array(nodes)
  for (const end of graph.links) degree[end]++
  gpu.exactLimit = exact ? Infinity : 0
  gpu.load(graph)
  if (firstStep) gpu.stepNodes = firstStep
  const moved = await gpu.run([ALPHA])
  const errors = []
  let errorSum = 0
  let forceSum = 0
  const samples = Math.min(1000, nodes)
  for (let s = 0; s < samples; s++) {
    const i = Math.floor((s * nodes) / samples)
    const [fx, fy] = exactForce(graph, degree, i)
    const ex = (moved[i * 3] - graph.positions[i * 3]) / DECAY - fx
    const ey = (moved[i * 3 + 1] - graph.positions[i * 3 + 1]) / DECAY - fy
    errorSum += ex * ex + ey * ey
    forceSum += fx * fx + fy * fy
    errors.push(Math.hypot(ex, ey))
  }
  errors.sort((a, b) => a - b)
  const typical = Math.sqrt(forceSum / samples)
  return {
    rms: Math.sqrt(errorSum / samples) / typical,
    median: errors[Math.floor(samples * 0.5)] / typical,
    p99: errors[Math.floor(samples * 0.99)] / typical,
  }
}

/** Settles a graph through the whole cooling schedule and measures the result. */
async function settle(gpu, { nodes, clustered, coincident }) {
  const graph = coincident ? withoutLinks(nodes) : makeGraph(nodes, clustered)
  if (coincident) graph.positions.fill(0)
  gpu.exactLimit = 0
  gpu.load(graph)
  const alphas = []
  for (let alpha = ALPHA; alpha > 0.006; alpha *= 1 - 0.045) alphas.push(alpha)
  let positions = graph.positions
  let previous = positions
  for (let i = 0; i < alphas.length; i += 4) {
    previous = positions
    positions = await gpu.run(alphas.slice(i, i + 4))
  }
  let finite = true
  let extent = 0
  let lastMove = 0
  for (let i = 0; i < nodes; i++) {
    const x = positions[i * 3]
    const y = positions[i * 3 + 1]
    finite &&= Number.isFinite(x) && Number.isFinite(y)
    extent = Math.max(extent, Math.hypot(x, y))
    lastMove += Math.hypot(x - previous[i * 3], y - previous[i * 3 + 1]) / nodes
  }
  return { finite, extent, lastMove, longestStep: gpu.longestStep }
}

/** Starts a second load while a run is under way and returns both results. */
async function supersede(gpu) {
  gpu.exactLimit = 0
  gpu.load(makeGraph(20000, false))
  const old = gpu.run([ALPHA, ALPHA, ALPHA, ALPHA])
  gpu.load(makeGraph(500, false))
  const fresh = await gpu.run([ALPHA])
  return { old: await old, freshLength: fresh?.length }
}

/** Builds an evenly spread graph that only repels and collides. */
function withoutLinks(nodes) {
  return { ...makeGraph(nodes, false), links: new Int32Array(0), centre: 0 }
}

/** Returns the largest distance from the origin, which is NaN when any coordinate is. */
function extentOf(positions) {
  return positions.reduce((most, at) => Math.max(most, Math.abs(at)), 0)
}

/** Returns the message a call throws or rejects with, or null when it succeeds. */
async function failureOf(call) {
  try {
    await call()
    return null
  } catch (err) {
    return String(err.message)
  }
}

/** Runs two ticks on graphs of zero, one and two nodes with both methods. */
async function tiny(gpu) {
  const found = []
  for (const exactLimit of [Infinity, 0]) {
    for (const nodes of [0, 1, 2]) {
      gpu.exactLimit = exactLimit
      gpu.load(withoutLinks(nodes))
      const positions = await gpu.run([ALPHA, ALPHA])
      found.push({ nodes, length: positions.length, finite: positions.every(Number.isFinite) })
    }
  }
  return { found }
}

/** Runs one tick on nodes that all start in one place. */
async function burst(gpu, { nodes, distanceMax }) {
  const graph = withoutLinks(nodes)
  graph.positions.fill(0)
  gpu.exactLimit = 0
  gpu.load({ ...graph, distanceMax: distanceMax ?? graph.distanceMax })
  const positions = await gpu.run([ALPHA])
  const places = new Set()
  for (let i = 0; i < nodes; i++) places.add(`${positions[i * 3]} ${positions[i * 3 + 1]}`)
  return { extent: extentOf(positions), places: places.size }
}

/** Runs one tick on eight nodes in one place with a ninth barely beside them. */
async function beside(gpu, { gap, distanceMax }) {
  const graph = withoutLinks(10)
  graph.positions.fill(0)
  graph.positions[8 * 3] = gap
  graph.positions[9 * 3] = 1000
  gpu.exactLimit = 0
  gpu.load({ ...graph, distanceMax })
  return { extent: extentOf(await gpu.run([ALPHA])) }
}

/** Offers graphs with unusable numbers and returns what each load throws. */
async function refuse(gpu, { nodes }) {
  const failures = {}
  for (const [name, value] of Object.entries({ nan: NaN, infinite: Infinity, huge: 2e19 })) {
    for (const part of ['positions', 'radii']) {
      const graph = withoutLinks(nodes)
      graph[part][1] = value
      failures[`${name} ${part}`] = await failureOf(() => gpu.load(graph))
    }
  }
  failures['nan charge'] = await failureOf(() => gpu.load({ ...withoutLinks(nodes), charge: NaN }))
  return { failures }
}

/** Runs one tick on a graph as wide as the input may be. */
async function widest(gpu, { nodes }) {
  const graph = withoutLinks(nodes)
  gpu.exactLimit = 0
  gpu.load({ ...graph, positions: graph.positions.map((at) => at * 1e9) })
  return { extent: extentOf(await gpu.run([ALPHA, ALPHA])) }
}

/** Spoils one node on the card and returns how much the others still move, as a share of a clean run. */
async function spoil(gpu, { nodes }) {
  const moves = []
  for (const spoiled of [false, true]) {
    const graph = withoutLinks(nodes)
    gpu.exactLimit = 0
    gpu.load(graph)
    if (spoiled) gpu.device.queue.writeBuffer(gpu.pos, 0, new Float32Array([NaN, NaN, NaN, 0]))
    const moved = await gpu.run([ALPHA])
    let sum = 0
    for (let k = 3; k < moved.length; k++) sum += Math.abs(moved[k] - graph.positions[k])
    moves.push(sum)
  }
  return { share: moves[1] / moves[0] }
}

/** Counts the buffers a layout creates and does not destroy in a call, and lets one of them fail if asked. */
async function countBuffers(gpu, call, failAt) {
  const { device } = gpu
  const live = new Set()
  let made = 0
  device.createBuffer = (options) => {
    if (++made === failAt) throw new Error('out of memory')
    const buffer = GPUDevice.prototype.createBuffer.call(device, options)
    live.add(buffer)
    buffer.destroy = () => {
      live.delete(buffer)
      GPUBuffer.prototype.destroy.call(buffer)
    }
    return buffer
  }
  try {
    return { ...(await call()), live: live.size }
  } finally {
    delete device.createBuffer
  }
}

/** Loads a graph onto a device that is too small for it. */
async function outgrow(gpu, { nodes, limits, failAt }) {
  const { device } = gpu
  const real = device.limits
  const all = {
    maxBufferSize: real.maxBufferSize,
    maxStorageBufferBindingSize: real.maxStorageBufferBindingSize,
    maxComputeWorkgroupsPerDimension: real.maxComputeWorkgroupsPerDimension,
  }
  Object.defineProperty(device, 'limits', { value: { ...all, ...limits }, configurable: true })
  gpu.exactLimit = 0
  try {
    const load = async () => ({ failure: await failureOf(() => gpu.load(withoutLinks(nodes))) })
    return await countBuffers(gpu, load, failAt)
  } finally {
    delete device.limits
  }
}

/** Runs a graph whose buffers the device refuses only after the load has returned. */
async function refusedLate(gpu, { nodes }) {
  const { device } = gpu
  device.createBuffer = ({ size, usage }) =>
    GPUDevice.prototype.createBuffer.call(device, { size, usage: usage & ~GPUBufferUsage.STORAGE })
  gpu.exactLimit = 0
  const failure = await failureOf(async () => {
    try {
      gpu.load(withoutLinks(nodes))
    } finally {
      delete device.createBuffer
    }
    await gpu.run([ALPHA])
  })
  gpu.load(withoutLinks(nodes))
  return { failure, next: await failureOf(() => gpu.run([ALPHA])) }
}

/** Frees a loaded graph and returns what the layout still holds. */
async function free(gpu, { nodes }) {
  gpu.exactLimit = 0
  return countBuffers(gpu, async () => {
    gpu.load(withoutLinks(nodes))
    await gpu.run([ALPHA])
    gpu.release()
    return { kept: gpu.latest.length + gpu.n }
  })
}

/** Lets one pipeline fail to compile and returns how many devices were destroyed. */
async function failCreate() {
  const { createComputePipelineAsync, destroy } = GPUDevice.prototype
  let destroyed = 0
  GPUDevice.prototype.createComputePipelineAsync = () => Promise.reject(new Error('refused'))
  GPUDevice.prototype.destroy = function () {
    destroyed++
    destroy.call(this)
  }
  try {
    return { created: (await GpuLayout.create()) !== null, destroyed }
  } finally {
    Object.assign(GPUDevice.prototype, { createComputePipelineAsync, destroy })
  }
}

/** Loads a graph on a layout whose device is gone. */
async function loadWhenLost() {
  const gpu = await createLayout()
  gpu.device.destroy()
  await gpu.device.lost
  return { failure: await failureOf(() => gpu.load(withoutLinks(100))) }
}

/** Returns which sizes the layout gives to the tree when left to itself, and how large their first step is. */
async function choose() {
  const gpu = await createLayout()
  const trees = {}
  const steps = {}
  for (const nodes of [15_000, 15_001]) {
    gpu.load(withoutLinks(nodes))
    trees[nodes] = gpu.tree !== null
    steps[nodes] = gpu.stepNodes
  }
  gpu.destroy()
  return { trees, steps }
}

/** Runs one tick with pretended step times and returns the size of the next step. */
async function resize(gpu, { nodes, stepNodes, times }) {
  gpu.exactLimit = Infinity
  gpu.load(withoutLinks(nodes))
  gpu.clock?.destroy()
  gpu.clock = { encodeCopy() {}, destroy() {}, read: async () => times.shift() }
  gpu.stepNodes = stepNodes
  await gpu.run([ALPHA])
  return { stepNodes: gpu.stepNodes, left: times.length }
}

/** Starts the real worker on a graph and returns its last positions and the buffers it still holds. */
async function work(_, { nodes, spoiled, stop }) {
  const worker = new Worker('/tests/pages/worker.js', { type: 'module' })
  const waiting = new Map()
  const next = (type) => new Promise((resolve) => waiting.set(type, resolve))
  worker.onmessage = ({ data }) => waiting.get(data.type)?.(data)
  worker.onerror = (event) => [...waiting.values()].forEach((done) => done({ error: event.message }))
  const { error } = await next('ready')
  if (error) throw new Error(error)
  const { positions, radii, links, dimensions, dist } = withoutLinks(nodes)
  if (spoiled !== undefined) positions[0] = Number(spoiled)
  const settings = { linkDistance: 1, repel: 1, linkForce: 0.3, centreForce: 0.01 }
  const done = next(stop ? 'tick' : 'end')
  worker.postMessage({ type: 'start', positions, radii, links, dimensions, dist, settings, immediate: false })
  const last = await done
  if (stop) worker.postMessage({ type: 'stop' })
  await new Promise((resolve) => setTimeout(resolve, 200))
  const counted = next('count')
  worker.postMessage({ type: 'count' })
  const { made, live } = await counted
  worker.terminate()
  return { made, live, length: last.positions.length, finite: last.positions.every(Number.isFinite) }
}

const jobs = {
  compareForces,
  settle,
  supersede,
  tiny,
  burst,
  beside,
  refuse,
  widest,
  spoil,
  outgrow,
  refusedLate,
  free,
  failCreate,
  loadWhenLost,
  choose,
  resize,
  work,
}

/** Waits for an adapter, because a browser that just started may have none yet. */
async function findAdapter() {
  for (let attempt = 0; attempt < 5; attempt++) {
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' })
    if (adapter) return adapter
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  return null
}

/** Creates a layout, or throws when it cannot start although there is an adapter. */
async function createLayout() {
  const gpu = await GpuLayout.create()
  if (!gpu) throw new Error('there is an adapter, but the layout did not start')
  return gpu
}

/** Runs one job and returns what it measured, or the error that stopped it. */
async function attempt(gpu, name, options) {
  const from = performance.now()
  try {
    return { ...(await jobs[name](gpu, options)), ms: performance.now() - from }
  } catch (err) {
    return { error: String(err?.stack ?? err) }
  }
}

/** Runs the jobs the test asks for and posts each result back. */
async function main() {
  const post = (body) => fetch('/result', { method: 'POST', body: JSON.stringify(body) })
  if (!(await findAdapter())) return post({ missing: 'no WebGPU adapter' })
  const gpu = await createLayout()
  const results = {}
  for (const [title, name, options] of await (await fetch('/jobs')).json()) {
    results[title] = await attempt(gpu, name, options ?? {})
  }
  await post({ results })
}

main().catch((err) => fetch('/result', { method: 'POST', body: JSON.stringify({ error: String(err?.stack ?? err) }) }))
