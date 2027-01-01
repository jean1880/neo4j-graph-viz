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
async function compareForces(gpu, { nodes, clustered, exact }) {
  const graph = makeGraph(nodes, clustered)
  const degree = new Uint32Array(nodes)
  for (const end of graph.links) degree[end]++
  gpu.exactLimit = exact ? Infinity : 0
  gpu.load(graph)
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
async function settle(gpu, { nodes, clustered }) {
  const graph = makeGraph(nodes, clustered)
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

const jobs = { compareForces, settle, supersede }

/** Asks for a layout a few times, because a browser that just started may have no adapter yet. */
async function createLayout() {
  for (let attempt = 0; attempt < 5; attempt++) {
    const gpu = await GpuLayout.create()
    if (gpu) return gpu
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  return null
}

/** Runs the jobs the test asks for and posts each result back. */
async function main() {
  const post = (body) => fetch('/result', { method: 'POST', body: JSON.stringify(body) })
  const gpu = await createLayout()
  if (!gpu) return post({ missing: 'no WebGPU adapter' })
  const results = []
  for (const [name, options] of await (await fetch('/jobs')).json()) {
    const from = performance.now()
    results.push({ ...(await jobs[name](gpu, options ?? {})), ms: performance.now() - from })
  }
  await post({ results })
}

main().catch((err) => fetch('/result', { method: 'POST', body: JSON.stringify({ error: String(err?.stack ?? err) }) }))
