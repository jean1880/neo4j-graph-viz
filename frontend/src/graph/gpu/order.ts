const LEVELS_2D = 24
const LEVELS_3D = 15
const SPLIT_3D = 5

/** Orders nodes along a Hilbert curve, so that consecutive nodes lie close together. */
export class SpatialOrder {
  private readonly high: Uint32Array
  private readonly low: Uint16Array
  private readonly counts = new Uint32Array(65536)
  private order: Uint32Array<ArrayBuffer>
  private spare: Uint32Array<ArrayBuffer>
  private readonly n: number
  private readonly dimensions: 2 | 3

  constructor(n: number, dimensions: 2 | 3) {
    this.n = n
    this.dimensions = dimensions
    this.high = new Uint32Array(n)
    this.low = new Uint16Array(n)
    this.order = new Uint32Array(n)
    this.spare = new Uint32Array(n)
  }

  /** Returns the node indices in curve order for packed xyz positions. */
  sort(positions: Float32Array): Uint32Array<ArrayBuffer> {
    const { n, high, low, order } = this
    const least = [Infinity, Infinity, Infinity]
    const most = [-Infinity, -Infinity, -Infinity]
    for (let i = 0; i < n; i++) {
      for (let axis = 0; axis < 3; axis++) {
        const at = positions[i * 3 + axis]
        if (at < least[axis]) least[axis] = at
        if (at > most[axis]) most[axis] = at
      }
    }
    const spans = most.map((top, axis) => top - least[axis])
    const levels = this.dimensions === 3 ? LEVELS_3D : LEVELS_2D
    const span = Math.max(...spans.slice(0, this.dimensions))
    const scale = span > 0 && Number.isFinite(span) ? (2 ** levels - 1) / span : 0
    const [minX, minY, minZ] = least

    for (let i = 0; i < n; i++) {
      const x = ((positions[i * 3] - minX) * scale) | 0
      const y = ((positions[i * 3 + 1] - minY) * scale) | 0
      if (this.dimensions === 3) this.place3d(i, x, y, ((positions[i * 3 + 2] - minZ) * scale) | 0)
      else this.place2d(i, x, y)
      order[i] = i
    }
    this.pass((i) => low[i])
    this.pass((i) => high[i] & 0xffff)
    this.pass((i) => high[i] >>> 16)
    return this.order
  }

  /** Stores the distance of a point along the plane's curve as the node's key. */
  private place2d(node: number, x: number, y: number): void {
    let top = 0
    let rest = 0
    for (let bit = LEVELS_2D - 1; bit >= 0; bit--) {
      const rx = (x >> bit) & 1
      const ry = (y >> bit) & 1
      const digit = (3 * rx) ^ ry
      if (bit >= 8) top = (top << 2) | digit
      else rest = (rest << 2) | digit
      if (ry === 0) {
        if (rx === 1) {
          x = ~x
          y = ~y
        }
        const swap = x
        x = y
        y = swap
      }
    }
    this.high[node] = top
    this.low[node] = rest
  }

  /** Stores the distance of a point along the volume's curve as the node's key. */
  private place3d(node: number, x: number, y: number, z: number): void {
    for (let q = 1 << (LEVELS_3D - 1); q > 1; q >>= 1) {
      const mask = q - 1
      if (x & q) x ^= mask
      if (y & q) x ^= mask
      else {
        const swap = (x ^ y) & mask
        x ^= swap
        y ^= swap
      }
      if (z & q) x ^= mask
      else {
        const swap = (x ^ z) & mask
        x ^= swap
        z ^= swap
      }
    }
    y ^= x
    z ^= y
    let flip = 0
    for (let q = 1 << (LEVELS_3D - 1); q > 1; q >>= 1) if (z & q) flip ^= q - 1
    x ^= flip
    y ^= flip
    z ^= flip

    let top = 0
    let rest = 0
    for (let bit = LEVELS_3D - 1; bit >= 0; bit--) {
      const digit = (((x >> bit) & 1) << 2) | (((y >> bit) & 1) << 1) | ((z >> bit) & 1)
      if (bit >= SPLIT_3D) top = (top << 3) | digit
      else rest = (rest << 3) | digit
    }
    this.high[node] = top
    this.low[node] = rest
  }

  /** Sorts the current order by one 16-bit digit, keeping ties in place. */
  private pass(digit: (node: number) => number): void {
    const { n, counts, order, spare } = this
    counts.fill(0)
    for (let i = 0; i < n; i++) counts[digit(i)]++
    let at = 0
    for (let d = 0; d < counts.length; d++) {
      const count = counts[d]
      counts[d] = at
      at += count
    }
    for (let i = 0; i < n; i++) spare[counts[digit(order[i])]++] = order[i]
    this.order = spare
    this.spare = order
  }
}
