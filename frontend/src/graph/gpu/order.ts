const LEVELS = 24
const RANGE = 2 ** LEVELS - 1

/** Orders nodes along a Hilbert curve, so that consecutive nodes lie close together. */
export class SpatialOrder {
  private readonly high: Uint32Array
  private readonly low: Uint16Array
  private readonly counts = new Uint32Array(65536)
  private order: Uint32Array<ArrayBuffer>
  private spare: Uint32Array<ArrayBuffer>

  private readonly n: number

  constructor(n: number) {
    this.n = n
    this.high = new Uint32Array(n)
    this.low = new Uint16Array(n)
    this.order = new Uint32Array(n)
    this.spare = new Uint32Array(n)
  }

  /** Returns the node indices in curve order for packed xyz positions. */
  sort(positions: Float32Array): Uint32Array<ArrayBuffer> {
    const { n, high, low } = this
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (let i = 0; i < n; i++) {
      const x = positions[i * 3]
      const y = positions[i * 3 + 1]
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
    }
    const span = Math.max(maxX - minX, maxY - minY)
    const scale = span > 0 && Number.isFinite(span) ? RANGE / span : 0

    for (let i = 0; i < n; i++) {
      let x = ((positions[i * 3] - minX) * scale) | 0
      let y = ((positions[i * 3 + 1] - minY) * scale) | 0
      let top = 0
      let rest = 0
      for (let bit = LEVELS - 1; bit >= 0; bit--) {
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
      high[i] = top
      low[i] = rest
      this.order[i] = i
    }
    this.pass((i) => low[i])
    this.pass((i) => high[i] & 0xffff)
    this.pass((i) => high[i] >>> 16)
    return this.order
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
