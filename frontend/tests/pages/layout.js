import { placeNew } from '/src/graph/around.ts'
import { GpuLayout } from '/src/graph/gpu/gpuLayout.ts'

const ALPHA = 0.35
const DECAY = 0.6
const COLLIDE = 0.5
const TUNING = { 2: { side: 2000, divisor: 30, reach: 12 }, 3: { side: 800, divisor: 55, reach: 8 } }

/** Returns a repeatable generator of numbers from 0 to 1. */
function generator(seed) {
  let state = seed
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 2 ** 32
  }
}

/** Builds a graph spread evenly, or with nine nodes in ten packed into six places. */
export function makeGraph(n, clustered, dimensions = 2) {
  const random = generator(7)
  const { side, divisor, reach } = TUNING[dimensions]
  const positions = new Float32Array(n * 3)
  const radii = new Float32Array(n)
  const links = new Int32Array(n * 6)
  for (let i = 0; i < n; i++) {
    const packed = clustered && random() < 0.9
    const place = Math.floor(random() * 6)
    const centre = [0.3 * side * Math.cos(place), 0.3 * side * Math.sin(place), 0.1 * side * (place % 3)]
    for (let axis = 0; axis < dimensions; axis++) {
      const away = 4 * Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(random() * 2 * Math.PI)
      positions[i * 3 + axis] = packed ? centre[axis] + away : (random() - 0.5) * side
    }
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
    dimensions,
    dist: 40,
    charge: -(40 * 40) / divisor,
    linkDist: 40,
    linkStrength: 0.3,
    centre: 0.01,
    distanceMax: 40 * reach,
  }
}

/** Builds a graph with links between near nodes, in which the last ones are new and the known ones have moved away from home. */
function makeMesh(known, added, dimensions = 2) {
  const nodes = known + added
  const random = generator(5)
  const side = Math.ceil(nodes ** (1 / dimensions))
  const ids = Uint32Array.from({ length: nodes }, (_, i) => i)
  for (let i = nodes - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    ;[ids[i], ids[j]] = [ids[j], ids[i]]
  }
  const homes = new Float32Array(nodes * 3)
  const links = []
  for (let cell = 0; cell < nodes; cell++) {
    for (let axis = 0; axis < dimensions; axis++) {
      const step = side ** axis
      const at = Math.floor(cell / step) % side
      homes[ids[cell] * 3 + axis] = (at - side / 2 + random() * 0.5) * 40
      if (at + 1 < side && cell + step < nodes) links.push(ids[cell], ids[cell + step])
    }
  }
  const fixed = new Uint8Array(nodes).fill(1, 0, known)
  const positions = homes.map((at, k) => (fixed[Math.floor(k / 3)] && k % 3 < dimensions ? at * 1.25 + 7 : at))
  return {
    ...withoutLinks(1, dimensions),
    positions,
    radii: new Float32Array(nodes).fill(4),
    links: Int32Array.from(links),
    distanceMax: 60,
    anchors: { fixed, homes },
  }
}

/** Returns how many numbers of known nodes changed, and the longest way from a new node to its nearest neighbour as a share of the usual link. */
function placesOf({ positions: before, links, anchors: { fixed } }, after) {
  const moved = after.reduce((sum, at, k) => sum + (fixed[Math.floor(k / 3)] && !Object.is(at, before[k]) ? 1 : 0), 0)
  const nearest = new Float32Array(fixed.length).fill(Infinity)
  const lengths = new Float32Array(links.length / 2).map((_, e) => {
    const [s, t] = [links[e * 2], links[e * 2 + 1]]
    const length = Math.hypot(...[0, 1, 2].map((axis) => after[s * 3 + axis] - after[t * 3 + axis]))
    for (const i of [s, t]) nearest[i] = Math.min(nearest[i], length)
    return length
  })
  const usual = lengths.sort()[lengths.length >> 1]
  const near = nearest.reduce((most, length, i) => (fixed[i] ? most : Math.max(most, length)), 0) / usual
  return { moved, near }
}

/** Settles the new nodes of a graph among the known ones, with one useless result on the way if asked. */
async function anchored(gpu, { known, added, exact, spoiled, dimensions }) {
  const graph = makeMesh(known, added, dimensions)
  const start = placeNew(graph.positions, graph.links, graph.anchors)
  gpu.exactLimit = exact ? Infinity : 0
  await gpu.allowFixed()
  gpu.load({ ...graph, positions: start, fixed: graph.anchors.fixed })
  if (spoiled) spoilTicks(gpu, NaN, 6, 1)
  const alphas = schedule()
  let after = start
  let moved = 0
  try {
    for (let i = 0; i < alphas.length; i += 4) {
      after = await gpu.run(alphas.slice(i, i + 4))
      moved = Math.max(moved, placesOf(graph, after).moved)
    }
  } finally {
    delete gpu.tick
  }
  return {
    moved,
    near: placesOf(graph, after).near,
    kept: gpu.lastGood.positions.every((at, k) => Object.is(at, after[k])),
    finite: after.every(Number.isFinite),
    stirred: (meanMove(start, after) * (known + added)) / added,
    limited: limited(gpu),
    tree: gpu.tree !== null,
  }
}

/** Compares the forces on the free nodes of a generated graph with the exact ones, and counts what changed of the fixed ones. */
async function anchoredForces(gpu, { nodes, every, clustered, exact, firstStep, reach, dimensions }) {
  const graph = makeGraph(nodes, clustered, dimensions)
  if (reach) graph.distanceMax = reach
  const fixed = new Uint8Array(nodes).map((_, i) => (i % every === 1 ? 0 : 1))
  gpu.exactLimit = exact ? Infinity : 0
  await gpu.allowFixed()
  const found = await forceErrors(gpu, { ...graph, fixed }, { firstStep })
  return { ...found, moved: placesOf({ ...graph, anchors: { fixed } }, gpu.lastGood.positions).moved }
}

/** Runs one tick on a new node in the middle of a crowd of known ones and returns how far it went. */
async function crowded(gpu, { nodes, exact }) {
  const graph = withoutLinks(nodes)
  graph.positions.set(graph.positions.map((at) => at / 1000))
  gpu.exactLimit = exact ? Infinity : 0
  await gpu.allowFixed()
  gpu.load({ ...graph, fixed: new Uint8Array(nodes).fill(1, 1) })
  const moved = await gpu.run([ALPHA])
  return { away: Math.hypot(moved[0] - graph.positions[0], moved[1] - graph.positions[1]) }
}

/** Returns the work the card is given for two ticks of a graph, in workgroups per dispatch, and the number of buffers made. */
async function passes(gpu, { nodes, exact }) {
  const { dispatchWorkgroups } = GPUComputePassEncoder.prototype
  const groups = []
  GPUComputePassEncoder.prototype.dispatchWorkgroups = function (count) {
    groups.push(count)
    dispatchWorkgroups.call(this, count)
  }
  gpu.exactLimit = exact ? Infinity : 0
  gpu.resize = () => {}
  try {
    return await countBuffers(gpu, async () => {
      gpu.load(withoutLinks(nodes))
      gpu.stepNodes = nodes
      await gpu.run([ALPHA, ALPHA])
      return { groups, timing: gpu.clock ? 2 : 0 }
    })
  } finally {
    GPUComputePassEncoder.prototype.dispatchWorkgroups = dispatchWorkgroups
    delete gpu.resize
  }
}

/** Computes the force on one node from every other node and from its links. */
function exactForce(graph, degree, i, alpha) {
  const { positions: p, radii, links } = graph
  const [x, y, z] = p.subarray(i * 3, i * 3 + 3)
  const force = [x, y, z].map((at) => -at * graph.centre * alpha)
  for (let j = 0; j < radii.length; j++) {
    if (j === i) continue
    const dx = x - p[j * 3]
    const dy = y - p[j * 3 + 1]
    const dz = z - p[j * 3 + 2]
    const l2 = dx * dx + dy * dy + dz * dz
    if (l2 < 1e-6) continue
    let push = l2 < graph.distanceMax ** 2 ? -(graph.charge * alpha) / l2 : 0
    const reach = radii[i] + radii[j]
    if (l2 < reach * reach) push += (reach / Math.sqrt(l2) - 1) * COLLIDE
    force[0] += dx * push
    force[1] += dy * push
    force[2] += dz * push
  }
  for (let e = 0; e < links.length; e += 2) {
    if (links[e] !== i && links[e + 1] !== i) continue
    for (const [mine, other] of [[links[e], links[e + 1]], [links[e + 1], links[e]]]) {
      if (mine !== i) continue
      const d = [0, 1, 2].map((axis) => p[other * 3 + axis] - p[i * 3 + axis])
      const l = Math.max(Math.hypot(...d), 1e-6)
      const share = degree[other] / (degree[mine] + degree[other])
      const pull = ((l - graph.linkDist) / l) * alpha * graph.linkStrength * share
      for (let axis = 0; axis < 3; axis++) force[axis] += d[axis] * pull
    }
  }
  return force
}

/** Compares the forces on a generated graph with the exact ones. */
async function compareForces(gpu, { nodes, clustered, exact, firstStep, dimensions, radius }) {
  const graph = makeGraph(nodes, clustered, dimensions)
  if (radius) graph.radii.fill(radius)
  gpu.exactLimit = exact ? Infinity : 0
  return forceErrors(gpu, graph, { firstStep })
}

/** Returns the errors of one tick's forces on sampled free nodes, without a limit on their speed, as shares of the root mean square force. */
async function forceErrors(gpu, graph, { firstStep, alpha = ALPHA }) {
  const nodes = graph.radii.length
  const degree = new Uint32Array(nodes)
  for (const end of graph.links) degree[end]++
  gpu.load(graph)
  if (firstStep) gpu.stepNodes = firstStep
  gpu.maxSpeed = 0
  const moved = await gpu.run([alpha])
  const errors = []
  let errorSum = 0
  let forceSum = 0
  const free = Array.from(degree, (_, i) => i).filter((i) => !graph.fixed?.[i])
  const samples = Math.min(1000, free.length)
  for (let s = 0; s < samples; s++) {
    const i = free[Math.floor((s * free.length) / samples)]
    const force = exactForce(graph, degree, i, alpha)
    const error = Math.hypot(
      ...force.map((f, axis) => (moved[i * 3 + axis] - graph.positions[i * 3 + axis]) / DECAY - f),
    )
    errorSum += error ** 2
    forceSum += Math.hypot(...force) ** 2
    errors.push(error)
  }
  errors.sort((a, b) => a - b)
  const typical = Math.sqrt(forceSum / samples)
  return {
    rms: Math.sqrt(errorSum / samples) / typical,
    median: errors[Math.floor(samples * 0.5)] / typical,
    p99: errors[Math.floor(samples * 0.99)] / typical,
  }
}

/** Returns the alphas of a whole settle. */
function schedule() {
  const alphas = []
  for (let alpha = ALPHA; alpha > 0.006; alpha *= 1 - 0.045) alphas.push(alpha)
  return alphas
}

/** Settles two groups in which every node is linked to all of the other group, with no other force. */
async function dense(gpu, { nodes, exact, dimensions = 2 }) {
  const half = nodes / 2
  const random = generator(7)
  const positions = new Float32Array(nodes * 3)
  const links = new Int32Array(half * half * 2)
  for (let i = 0; i < nodes; i++) {
    positions[i * 3] = i < half ? -1000 : 1000
    for (let axis = 1; axis < dimensions; axis++) positions[i * 3 + axis] = (random() - 0.5) * 200
  }
  for (let e = 0; e < half * half; e++) links.set([Math.floor(e / half), half + (e % half)], e * 2)
  const radii = new Float32Array(nodes)
  gpu.exactLimit = exact ? Infinity : 0
  gpu.load({
    ...{ positions, radii, links, dimensions, dist: 0, charge: 0, centre: 0, distanceMax: 0 },
    linkDist: 100,
    linkStrength: 0.35,
  })
  const alphas = schedule()
  const near = await gpu.run(alphas.slice(0, -4))
  const found = await gpu.run(alphas.slice(-4))
  let length = 0
  for (let i = 0; i < half; i++) {
    length += Math.hypot(...[0, 1, 2].map((axis) => found[i * 3 + axis] - found[(half + i) * 3 + axis])) / half
  }
  return { finite: found.every(Number.isFinite), length, lastMove: meanMove(near, found), limited: limited(gpu) }
}

/** Returns whether the layout has had to limit the links of the loaded graph. */
function limited(gpu) {
  return gpu.maxStiffness < 100
}

/** Spoils one node on the card before some of the coming ticks, after a number of untouched ones. */
function spoilTicks(gpu, spoiled, untouched, count) {
  const { tick } = gpu
  let at = 0
  gpu.tick = function (...args) {
    const due = at >= untouched && at < untouched + count
    at++
    if (due) this.device.queue.writeBuffer(this.pos, 0, new Float32Array([Number(spoiled), 0, 0, 0]))
    return tick.apply(this, args)
  }
}

/** Spoils one node before the given number of ticks and returns how the run ends, what is kept and how the next load does. */
async function diverge(gpu, { nodes, spoiled, times, exact, dimensions }) {
  gpu.exactLimit = exact ? Infinity : 0
  gpu.load(withoutLinks(nodes, dimensions))
  const good = await gpu.run([ALPHA])
  spoilTicks(gpu, spoiled, 0, times)
  let result = null
  const failure = await failureOf(async () => (result = await gpu.run([ALPHA])))
  delete gpu.tick
  const found = {
    failure,
    limited: limited(gpu),
    kept: gpu.lastGood.positions?.every((at, k) => at === good[k]),
    finite: result?.every(Number.isFinite),
    moved: result && meanMove(good, result),
  }
  gpu.load(withoutLinks(nodes, dimensions))
  return { ...found, next: await failureOf(() => gpu.run([ALPHA])), nextLimited: limited(gpu) }
}

/** Lets one long run fail after some good ticks and compares what it kept with a clean run up to the kept alpha. */
async function snapshot(gpu, { nodes, untouched }) {
  const alphas = schedule().slice(0, 12)
  gpu.exactLimit = 0
  gpu.load(withoutLinks(nodes))
  spoilTicks(gpu, NaN, untouched, Infinity)
  const failure = await failureOf(() => gpu.run(alphas))
  delete gpu.tick
  const { positions, alpha } = gpu.lastGood
  const ticks = alphas.indexOf(alpha) + 1
  gpu.load(withoutLinks(nodes))
  const clean = ticks > 0 ? await gpu.run(alphas.slice(0, ticks)) : positions
  return { failure, ticks, apart: extentOf(clean.map((at, k) => at - positions[k])) }
}

/** Returns the errors of the springs alone in a graph where every node has the same number of links. */
async function springs(gpu, { nodes, degree, strength, exact, dimensions = 2 }) {
  const random = generator(11)
  const graph = { ...withoutLinks(nodes, dimensions), charge: 0, distanceMax: 0, linkStrength: strength }
  graph.radii.fill(0)
  graph.links = new Int32Array(nodes * degree)
  for (let turn = 0; turn < degree / 2; turn++) {
    const away = 1 + Math.floor(random() * (nodes - 1))
    for (let i = 0; i < nodes; i++) graph.links.set([i, (i + away) % nodes], (turn * nodes + i) * 2)
  }
  gpu.exactLimit = exact ? Infinity : 0
  return { ...(await forceErrors(gpu, graph, { alpha: ALPHA * (1 - 0.045) })), limited: limited(gpu) }
}

/** Runs one tick on 32 nodes close together and one far from them, and returns how far that one moves. */
async function alone(gpu, { dimensions }) {
  const graph = withoutLinks(33, dimensions)
  graph.positions.set(graph.positions.map((at) => at / 100))
  graph.positions.set([5000, 0, 0], 32 * 3)
  gpu.exactLimit = 0
  gpu.load(graph)
  const moved = await gpu.run([ALPHA])
  const travel = (i) => Math.hypot(...[0, 1, 2].map((axis) => moved[i * 3 + axis] - graph.positions[i * 3 + axis]))
  return { lone: travel(32), other: travel(0) }
}

/** Settles a graph through the whole cooling schedule and measures the result. */
async function settle(gpu, { nodes, clustered, coincident, dimensions }) {
  const graph = coincident ? withoutLinks(nodes, dimensions) : makeGraph(nodes, clustered, dimensions)
  if (coincident) graph.positions.fill(0)
  gpu.exactLimit = 0
  gpu.load(graph)
  const alphas = schedule()
  let positions = graph.positions
  let previous = positions
  for (let i = 0; i < alphas.length; i += 4) {
    previous = positions
    positions = await gpu.run(alphas.slice(i, i + 4))
  }
  let extent = 0
  let depth = 0
  let lastMove = 0
  for (let i = 0; i < nodes; i++) {
    const at = positions.subarray(i * 3, i * 3 + 3)
    extent = Math.max(extent, Math.hypot(...at))
    depth = Math.max(depth, Math.abs(at[2]))
    lastMove += Math.hypot(...at.map((v, axis) => v - previous[i * 3 + axis])) / nodes
  }
  return { finite: positions.every(Number.isFinite), extent, depth, lastMove }
}

/** Loads a second graph while a step of the first is on the card, and compares its result with an undisturbed run. */
async function supersede(gpu) {
  const { queue } = gpu.device
  gpu.exactLimit = 0
  gpu.load(makeGraph(500, false))
  const calm = await gpu.run([ALPHA])
  gpu.load(makeGraph(20000, false))
  let steps = 0
  let ended = false
  const submitted = new Promise((resolve) => {
    queue.submit = (commands) => {
      steps++
      GPUQueue.prototype.submit.call(queue, commands)
      resolve()
    }
  })
  const old = gpu.run([ALPHA, ALPHA, ALPHA, ALPHA]).finally(() => (ended = true))
  await submitted
  const before = { steps, ended }
  delete queue.submit
  gpu.load(makeGraph(500, false))
  const fresh = await gpu.run([ALPHA])
  const apart = extentOf(fresh.map((at, k) => at - calm[k]))
  return { before, old: await old, length: fresh.length, finite: fresh.every(Number.isFinite), apart }
}

/** Builds an evenly spread graph that only repels and collides. */
function withoutLinks(nodes, dimensions) {
  return { ...makeGraph(nodes, false, dimensions), links: new Int32Array(0), centre: 0 }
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
async function burst(gpu, { nodes, distanceMax, dimensions }) {
  const graph = withoutLinks(nodes, dimensions)
  graph.positions.fill(0)
  gpu.exactLimit = 0
  gpu.load({ ...graph, distanceMax: distanceMax ?? graph.distanceMax })
  const positions = await gpu.run([ALPHA])
  const places = new Set()
  for (let i = 0; i < nodes; i++) places.add(positions.slice(i * 3, i * 3 + 3).join())
  return { extent: extentOf(positions), places: places.size }
}

/** Runs one tick on eight nodes in one place with a ninth barely beside them. */
async function beside(gpu, { gap, distanceMax, dimensions }) {
  const graph = withoutLinks(10, dimensions)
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
  const wide = withoutLinks(nodes)
  wide.radii[1] = 70_000
  failures['wide radius'] = await failureOf(() => gpu.load(wide))
  failures['nan charge'] =await failureOf(() => gpu.load({ ...withoutLinks(nodes), charge: NaN }))
  return { failures }
}

/** Runs one tick on a graph as wide as the input may be. */
async function widest(gpu, { nodes, dimensions }) {
  const graph = withoutLinks(nodes, dimensions)
  gpu.exactLimit = 0
  gpu.load({ ...graph, positions: graph.positions.map((at) => at * 1e9) })
  return { extent: extentOf(await gpu.run([ALPHA, ALPHA])) }
}

/** Returns the positions on the card as they are, four numbers per node. */
async function copyPositions({ device, pos }) {
  const usage = GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  const staging = device.createBuffer({ size: pos.size, usage })
  const encoder = device.createCommandEncoder()
  encoder.copyBufferToBuffer(pos, 0, staging, 0, pos.size)
  device.queue.submit([encoder.finish()])
  await staging.mapAsync(GPUMapMode.READ)
  const copied = new Float32Array(staging.getMappedRange()).slice()
  staging.destroy()
  return copied
}

/** Spoils one node on the card, or none, and returns how many others move in one tick and the marks left after the last node. */
async function spoil(gpu, { nodes, spoiled, dimensions }) {
  const graph = withoutLinks(nodes, dimensions)
  gpu.exactLimit = 0
  gpu.load(graph)
  if (spoiled) gpu.device.queue.writeBuffer(gpu.pos, 0, new Float32Array([NaN, NaN, NaN, 0]))
  gpu.tree.reorder(gpu.latest)
  await gpu.tick(ALPHA, gpu.epoch)
  const copied = await copyPositions(gpu)
  let movers = 0
  for (let i = 1; i < nodes; i++) {
    if ([0, 1, 2].some((axis) => copied[i * 4 + axis] !== graph.positions[i * 3 + axis])) movers++
  }
  return { movers, marks: [...copied.subarray(nodes * 4, nodes * 4 + 2)] }
}

/** Writes one wrong number into what the shaders look places up in and returns how the run ends and what is kept. */
async function corrupt(gpu, { nodes, what, exact, dimensions }) {
  const graph = makeGraph(nodes, false, dimensions)
  gpu.exactLimit = exact ? Infinity : 0
  gpu.load(graph)
  const good = await gpu.run([ALPHA])
  const write = (buffer, word, value) =>
    gpu.device.queue.writeBuffer(buffer, word * 4, new Uint32Array([value]))
  const wrong = {
    order: () => write(gpu.tree.orderBuffer, 5, nodes),
    offset: () => write(gpu.owned[3], 5, 0xffffffff),
    target: () => write(gpu.owned[4], 5, nodes),
    levels: () => write(gpu.owned.at(-1), 4, table[4 + table[0] * 4]),
  }
  const table = gpu.tree?.parts[0].table
  const { tick } = gpu
  gpu.tick = function (...args) {
    wrong[what]()
    return tick.apply(this, args)
  }
  const failure = await failureOf(() => gpu.run([ALPHA]))
  delete gpu.tick
  const kept = gpu.lastGood.positions.every((at, k) => at === good[k])
  gpu.load(graph)
  return { failure, kept, next: await failureOf(() => gpu.run([ALPHA])) }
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
    return { ...(await call()), made, live: live.size }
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

/** Returns which sizes the layout gives to the tree when left to itself, and how many nodes its first two steps cover and whether they build the tree. */
async function choose() {
  const gpu = await createLayout()
  const trees = {}
  const steps = {}
  for (const nodes of [15_000, 15_001]) {
    gpu.load(withoutLinks(nodes))
    trees[nodes] = gpu.tree !== null
    const { submitStep } = gpu
    gpu.submitStep = function (alpha, start, count, build) {
      const list = (steps[nodes] ??= [])
      if (list.length < 2) list.push([count, build])
      submitStep.call(this, alpha, start, count, build)
    }
    await gpu.run([ALPHA])
    delete gpu.submitStep
  }
  gpu.destroy()
  return { trees, steps }
}

/** Runs ticks on a card that pretends to need the given times for the tree, each node and odd steps, read from the card or only by the clock. */
async function pace(gpu, { nodes, ticks, build, each, odd = {}, quickEvery, exact, untimed }) {
  const { queue } = gpu.device
  gpu.exactLimit = exact ? Infinity : 0
  gpu.load(withoutLinks(nodes))
  const steps = []
  let now = 0
  const { submitStep } = gpu
  gpu.submitStep = function (alpha, start, count, built) {
    submitStep.call(this, alpha, start, count, built)
    const quick = quickEvery && steps.length % quickEvery === 0
    const took = quick ? 1 : (odd[steps.length] ?? (built ? build : 0) + count * each)
    steps.push({ built, start, count, took })
    now += took
  }
  gpu.clock?.destroy()
  gpu.clock = { encodeCopy() {}, destroy() {}, read: async () => (untimed ? null : steps.at(-1).took) }
  const { checkPace } = gpu
  delete gpu.checkPace
  let waits = 0
  queue.onSubmittedWorkDone = async () => void waits++
  performance.now = () => now
  try {
    const failure = await failureOf(() => gpu.run(Array(ticks).fill(ALPHA)))
    const { positions } = gpu.lastGood
    return { failure, steps, waits, kept: positions?.length, finite: positions?.every(Number.isFinite) }
  } finally {
    delete performance.now
    delete queue.onSubmittedWorkDone
    delete gpu.submitStep
    gpu.checkPace = checkPace
  }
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

/** Returns the mean distance between the same nodes in two layouts. */
function meanMove(from, to) {
  let sum = 0
  for (let k = 0; k < to.length; k += 3) {
    sum += Math.hypot(to[k] - from[k], to[k + 1] - from[k + 1], to[k + 2] - from[k + 2])
  }
  return sum / (to.length / 3)
}

/** Starts the real worker on a graph, which may have new nodes among known ones or get useless results after some good ones, and returns what it sent and still holds. */
async function work(_, { nodes, added, spoiled, stop, goodResults, linked, dimensions: wanted }) {
  const worker = new Worker('/tests/pages/worker.js', { type: 'module' })
  const waiting = new Map()
  const sent = []
  const next = (type) => new Promise((resolve) => waiting.set(type, resolve))
  worker.onmessage = ({ data }) => {
    if (data.positions) sent.push(data)
    waiting.get(data.type)?.(data)
  }
  worker.onerror = (event) => [...waiting.values()].forEach((done) => done({ error: event.message }))
  const { error } = await next('ready')
  if (error) throw new Error(error)
  const known = added ? makeMesh(nodes, added, wanted) : null
  const { positions, radii, links, dimensions, dist, anchors } = known ?? (linked ? makeGraph(nodes, true) : withoutLinks(nodes))
  if (spoiled !== undefined) positions[0] = Number(spoiled)
  if (goodResults !== undefined) worker.postMessage({ type: 'spoil', goodResults })
  const settings = { linkDistance: 1, repel: 1, linkForce: 0.3, centreForce: 0.01 }
  const done = next(stop ? 'tick' : 'end')
  const graph = { positions, radii, links, dimensions, dist, anchors }
  worker.postMessage({ type: 'start', ...graph, settings, immediate: false, run: 7 })
  const last = await done
  if (stop) worker.postMessage({ type: 'stop' })
  await new Promise((resolve) => setTimeout(resolve, 200))
  const counted = next('count')
  worker.postMessage({ type: 'count' })
  const { made, live } = await counted
  worker.terminate()
  const found = {
    made,
    live,
    length: last.positions.length,
    finite: sent.every((result) => result.positions.every(Number.isFinite)),
    runs: [...new Set(sent.map((result) => result.run))],
    results: sent.length,
  }
  if (known) {
    const places = sent.map((result) => placesOf(known, result.positions))
    Object.assign(found, { moved: Math.max(...places.map(({ moved }) => moved)), near: places.at(-1).near })
  }
  if (goodResults > 0) {
    const states = [...(known ? [] : [positions]), ...sent.map((result) => result.positions)]
    found.fromGood = meanMove(states[goodResults], states[goodResults + 1])
    found.fromStart = meanMove(states[0], states[goodResults + 1])
  }
  return found
}

/** Settles a graph on the card through the page's own code, adds nodes, and returns how far the others moved here and in a later page. */
async function steady(_, { nodes, added, dimensions }) {
  const { createSimulation } = await import('/src/graph/simulation.ts')
  const { DEFAULT_SETTINGS } = await import('/src/graph/settings.ts')
  const page = await import('/src/graph/steady.ts')
  const later = await import('/src/graph/steady.ts?later')
  const graph = makeGraph(nodes + added, true, dimensions)
  const shelf = `${dimensions}D`
  const load = (count) =>
    Array.from({ length: count }, (_, i) => {
      const [x, y, z] = graph.positions.subarray(i * 3, i * 3 + 3)
      return { id: `${i}`, x, y, z, hx: x, hy: y, hz: z, rw: 4 }
    })
  const links = (count) =>
    Array.from({ length: count * 3 }, (_, e) => ({ source: `${e % count}`, target: `${graph.links[e * 2 + 1] % nodes}` }))
  const settle = async (loaded) => {
    await page.openShelf(shelf, loaded)
    await new Promise((resolve) => {
      const simulation = createSimulation({ onTick() {}, onEnd: resolve }, (end) => end)
      simulation.start(loaded, links(loaded.length), dimensions, graph.dist)
    })
    return loaded
  }
  const before = await settle(load(nodes))
  await new Promise((resolve) => setTimeout(resolve, 200))
  const fresh = load(nodes + added)
  await later.openShelf(shelf, fresh)
  const plan = later.planSettle(fresh, dimensions, later.forcesOf(DEFAULT_SETTINGS[dimensions]))
  const after = await settle(load(nodes + added))
  const farthest = (at) => Math.max(...before.map(({ x, y, z }, i) => Math.hypot(...[x, y, z].map((c, axis) => c - at(i)[axis]))))
  return {
    settled: farthest((i) => graph.positions.subarray(i * 3, i * 3 + 3)),
    here: farthest((i) => [after[i].x, after[i].y, after[i].z]),
    later: farthest((i) => plan.positions.subarray(i * 3, i * 3 + 3)),
    stay: plan.anchors?.fixed.reduce((sum, mark) => sum + mark, 0),
    finite: after.every(({ x, y, z }) => [x, y, z].every(Number.isFinite)),
  }
}

const jobs = {
  steady,
  anchored,
  anchoredForces,
  crowded,
  passes,
  compareForces,
  settle,
  dense,
  diverge,
  snapshot,
  springs,
  alone,
  supersede,
  tiny,
  burst,
  beside,
  refuse,
  widest,
  spoil,
  corrupt,
  outgrow,
  refusedLate,
  free,
  failCreate,
  loadWhenLost,
  choose,
  pace,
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

/** Creates a layout that bears with a slow software adapter, or throws when it cannot start although there is an adapter. */
async function createLayout() {
  const gpu = await GpuLayout.create()
  if (!gpu) throw new Error('there is an adapter, but the layout did not start')
  gpu.checkPace = () => {}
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
