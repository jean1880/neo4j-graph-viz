import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SpatialOrder } from '../src/graph/gpu/order.ts'

/** Places side x side nodes on a grid, in row order. */
function grid(side) {
  const positions = new Float32Array(side * side * 3)
  for (let i = 0; i < side * side; i++) positions.set([i % side, Math.floor(i / side), 0], i * 3)
  return positions
}

test('neighbours on the curve are neighbours on a grid', () => {
  const side = 64
  const positions = grid(side)
  const order = new SpatialOrder(side * side).sort(positions)
  assert.equal(new Set(order).size, side * side)
  let steps = 0
  for (let k = 1; k < order.length; k++) {
    const a = order[k - 1]
    const b = order[k]
    steps += Math.hypot(positions[a * 3] - positions[b * 3], positions[a * 3 + 1] - positions[b * 3 + 1])
  }
  assert.ok(steps / (order.length - 1) < 1.1, `mean step ${steps / (order.length - 1)}`)
})

test('sorting again gives every node once, also when all positions are equal', () => {
  const order = new SpatialOrder(1000)
  for (const positions of [new Float32Array(3000), new Float32Array(3000).map((_, i) => (i * 37) % 101)]) {
    const sorted = Array.from(order.sort(positions)).sort((a, b) => a - b)
    assert.deepEqual(sorted, Array.from({ length: 1000 }, (_, i) => i))
  }
})
