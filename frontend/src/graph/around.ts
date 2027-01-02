/** Nodes that stay where they are, and where the server had every node before the browser settled them. */
export interface Anchors {
  fixed: Uint8Array
  homes: Float32Array
}

/** How nodes act on each other: a negative charge pushes apart, and beyond `reach` two nodes ignore each other. */
export interface Forces {
  charge: number
  linkDist: number
  linkStrength: number
  reach: number
}

const KEEP_SPEED = 0.6
const COMPARED_AT_ONCE = 1_000_000

/** Returns the middle of the chosen nodes and their root mean square distance from it. */
function spreadOf(positions: Float32Array, chosen: number[]): { middle: number[]; size: number } {
  const middle = [0, 1, 2].map(
    (axis) => chosen.reduce((sum, i) => sum + positions[i * 3 + axis], 0) / chosen.length,
  )
  const squares = chosen.reduce(
    (sum, i) => sum + middle.reduce((s, m, axis) => s + (positions[i * 3 + axis] - m) ** 2, 0),
    0,
  )
  return { middle, size: Math.sqrt(squares / chosen.length) }
}

/** Returns the numbers of the nodes that carry the given mark. */
function marked(fixed: Uint8Array, mark: 0 | 1): number[] {
  const out: number[] = []
  for (let i = 0; i < fixed.length; i++) if (fixed[i] === mark) out.push(i)
  return out
}

/** Returns the nodes linked to each free node, leaving out links to itself. */
function neighboursOf(fixed: Uint8Array, links: Int32Array): number[][] {
  const out: number[][] = new Array(fixed.length)
  for (const i of marked(fixed, 0)) out[i] = []
  for (let j = 0; j < links.length; j += 2) {
    const s = links[j]
    const t = links[j + 1]
    if (s === t) continue
    if (!fixed[s]) out[s].push(t)
    if (!fixed[t]) out[t].push(s)
  }
  return out
}

/** Returns all positions with each free node moved from its place in the server's layout to the matching place among the fixed ones. */
export function placeNew(
  start: Float32Array,
  links: Int32Array,
  { fixed, homes }: Anchors,
): Float32Array<ArrayBuffer> {
  const positions = new Float32Array(start)
  const free = marked(fixed, 0)
  if (free.length === 0) return positions
  const neighbours = neighboursOf(fixed, links)
  const anchored = marked(fixed, 1)
  const from = spreadOf(homes, anchored)
  const to = spreadOf(positions, anchored)
  const scale = from.size > 0 && to.size > 0 ? to.size / from.size : 1

  const placed = fixed.slice()
  const queued = fixed.slice()
  const queue = free.filter((i) => neighbours[i].some((j) => fixed[j]))
  for (const i of queue) queued[i] = 1
  for (let at = 0; at < queue.length; at++) {
    const i = queue[at]
    const near = neighbours[i].filter((j) => placed[j])
    for (let axis = 0; axis < 3; axis++) {
      let sum = 0
      for (const j of near) {
        sum += positions[j * 3 + axis] + (homes[i * 3 + axis] - homes[j * 3 + axis]) * scale
      }
      positions[i * 3 + axis] = sum / near.length
    }
    placed[i] = 1
    for (const j of neighbours[i]) {
      if (queued[j]) continue
      queued[j] = 1
      queue.push(j)
    }
  }
  for (const i of free) {
    if (placed[i]) continue
    for (let axis = 0; axis < 3; axis++) {
      positions[i * 3 + axis] = to.middle[axis] + (homes[i * 3 + axis] - from.middle[axis]) * scale
    }
  }
  return positions
}

/** Groups nodes by the cell they are in, so that the near ones can be found without trying all. */
class Cells {
  private readonly cells = new Map<number, number[]>()

  constructor(
    private readonly positions: Float32Array,
    private readonly side: number,
    nodes: number[],
  ) {
    for (const i of nodes) {
      const key = this.key(i, 0, 0, 0)
      const cell = this.cells.get(key)
      if (cell) cell.push(i)
      else this.cells.set(key, [i])
    }
  }

  /** Returns the number of the cell that lies the given steps away from the cell of node `i`. */
  private key(i: number, dx: number, dy: number, dz: number): number {
    const at = (axis: number) => Math.floor(this.positions[i * 3 + axis] / this.side)
    return (
      Math.imul(at(0) + dx, 73856093) ^ Math.imul(at(1) + dy, 19349663) ^ Math.imul(at(2) + dz, 83492791)
    )
  }

  /** Returns the nodes in the cell of node `i` and in those next to it. */
  around(i: number, dimensions: 2 | 3): number[][] {
    const depth = dimensions === 3 ? [-1, 0, 1] : [0]
    const keys = new Set<number>()
    for (const dx of [-1, 0, 1]) {
      for (const dy of [-1, 0, 1]) for (const dz of depth) keys.add(this.key(i, dx, dy, dz))
    }
    return [...keys].map((key) => this.cells.get(key) ?? [])
  }
}

/** Moves the free nodes to where there is room among the fixed ones; yields after each tick and, in crowded graphs, several times during one. */
export function* settleAround(
  positions: Float32Array,
  radii: Float32Array,
  links: Int32Array,
  fixed: Uint8Array,
  dimensions: 2 | 3,
  forces: Forces,
  alphas: number[],
): Generator<void> {
  const free = marked(fixed, 0)
  if (free.length === 0) return
  const neighbours = neighboursOf(fixed, links)

  const { charge, linkDist, linkStrength, reach } = forces
  const speed = new Float32Array(positions.length)
  const still = new Cells(positions, reach, marked(fixed, 1))
  const push = [0, 0, 0]
  let compared = 0
  for (const alpha of alphas) {
    const moving = new Cells(positions, reach, free)
    for (const i of free) {
      if (compared > COMPARED_AT_ONCE) {
        compared = 0
        yield
      }
      compared += neighbours[i].length
      const at = i * 3
      push.fill(0)
      for (const cell of [...still.around(i, dimensions), ...moving.around(i, dimensions)]) {
        compared += cell.length + 1
        for (const j of cell) {
          if (j === i) continue
          const dx = positions[j * 3] - positions[at]
          const dy = positions[j * 3 + 1] - positions[at + 1]
          const dz = positions[j * 3 + 2] - positions[at + 2]
          const square = dx * dx + dy * dy + dz * dz
          if (square >= reach * reach) continue
          if (square === 0) {
            push[0] += (i < j ? -1 : 1) * linkDist * alpha
            continue
          }
          const length = Math.sqrt(square)
          const overlap = Math.max(0, radii[i] + radii[j] - length)
          const force = (charge * alpha) / Math.max(square, 1) - overlap / length
          push[0] += dx * force
          push[1] += dy * force
          push[2] += dz * force
        }
      }
      const strength = linkStrength / Math.max(1, neighbours[i].length * linkStrength)
      for (const j of neighbours[i]) {
        const dx = positions[j * 3] - positions[at]
        const dy = positions[j * 3 + 1] - positions[at + 1]
        const dz = positions[j * 3 + 2] - positions[at + 2]
        const length = Math.hypot(dx, dy, dz)
        if (length === 0) continue
        const force = ((length - linkDist) / length) * alpha * strength
        push[0] += dx * force
        push[1] += dy * force
        push[2] += dz * force
      }
      for (let axis = 0; axis < dimensions; axis++) {
        speed[at + axis] = (speed[at + axis] + push[axis]) * KEEP_SPEED
      }
      const fast = Math.hypot(speed[at], speed[at + 1], speed[at + 2]) / linkDist
      if (fast > 1) for (let axis = 0; axis < 3; axis++) speed[at + axis] /= fast
    }
    for (const i of free) {
      for (let axis = 0; axis < dimensions; axis++) positions[i * 3 + axis] += speed[i * 3 + axis]
    }
    yield
  }
}
