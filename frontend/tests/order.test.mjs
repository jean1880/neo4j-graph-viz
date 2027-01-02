import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SpatialOrder } from '../src/graph/gpu/order.ts'

/** Places one node on each point of a square or cubic grid. */
function grid(side, dimensions) {
  const positions = new Float32Array(side ** dimensions * 3)
  for (let i = 0; i < side ** dimensions; i++) {
    positions.set([i % side, Math.floor(i / side) % side, Math.floor(i / side ** 2)], i * 3)
  }
  return positions
}

for (const [side, dimensions] of [[64, 2], [16, 3]]) {
  test(`neighbours on the curve are neighbours on a ${dimensions}D grid`, () => {
    const positions = grid(side, dimensions)
    const order = new SpatialOrder(side ** dimensions, dimensions).sort(positions)
    assert.equal(new Set(order).size, side ** dimensions)
    let steps = 0
    for (let k = 1; k < order.length; k++) {
      const [a, b] = [order[k - 1] * 3, order[k] * 3]
      steps += Math.hypot(...[0, 1, 2].map((axis) => positions[a + axis] - positions[b + axis]))
    }
    const mean = steps / (order.length - 1)
    assert.ok(mean < 1.1, `mean step ${mean}`)
  })

  test(`sorting again gives every node once in ${dimensions}D, also when all positions are equal`, () => {
    const order = new SpatialOrder(1000, dimensions)
    for (const positions of [new Float32Array(3000), new Float32Array(3000).map((_, i) => (i * 37) % 101)]) {
      const sorted = Array.from(order.sort(positions)).sort((a, b) => a - b)
      assert.deepEqual(sorted, Array.from({ length: 1000 }, (_, i) => i))
    }
  })
}
