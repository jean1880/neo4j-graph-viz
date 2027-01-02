import assert from 'node:assert/strict'
import { test } from 'node:test'
import { StepClock } from '../src/graph/gpu/clock.ts'

globalThis.GPUBufferUsage = { QUERY_RESOLVE: 1, COPY_SRC: 2, COPY_DST: 4, MAP_READ: 8 }
globalThis.GPUMapMode = { READ: 1 }

/** Creates a clock on a device that reports the given two times. */
function clockOf(from, to) {
  const buffer = {
    mapAsync: async () => {},
    getMappedRange: () => new BigUint64Array([from, to]).buffer,
    unmap() {},
  }
  return new StepClock({ createQuerySet: () => ({}), createBuffer: () => buffer })
}

for (const [name, from, to, expected] of [
  ['the time between the two', 1_000_000n, 3_500_000n, 2.5],
  ['zero for a pass shorter than the clock can tell', 1_000_000n, 1_000_000n, 0],
  ['nothing when the times were never written', 0n, 0n, null],
  ['nothing when the times run backwards', 2_000_000n, 1_000_000n, null],
]) {
  test(`the step clock returns ${name}`, async () => {
    assert.equal(await clockOf(from, to).read(), expected)
  })
}
