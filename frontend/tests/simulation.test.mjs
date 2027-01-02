import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const vite = await createServer({
  root: fileURLToPath(new URL('..', import.meta.url)),
  configFile: false,
  appType: 'custom',
  logLevel: 'error',
  optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
})
after(() => vite.close())
const { createSimulation } = await vite.ssrLoadModule('/src/graph/simulation.ts')

globalThis.window = { matchMedia: () => ({ matches: false }) }

/** Creates a simulation on a worker that only answers when told to. */
function createDriven() {
  const calls = []
  const starts = []
  let worker
  globalThis.Worker = class {
    constructor() {
      worker = this
    }
    postMessage(message) {
      if (message.type === 'start') starts.push(message)
    }
    terminate() {}
  }
  const callbacks = { onTick: () => calls.push('tick'), onEnd: () => calls.push('end') }
  const simulation = createSimulation(callbacks, (end) => end)
  const answer = (start, type, at) => {
    const positions = new Float32Array(start.positions.length).fill(at)
    worker.onmessage({ data: { type, run: start.run, positions } })
  }
  return { simulation, starts, calls, answer }
}

/** Creates nodes that all lie at one coordinate. */
function nodesAt(at, count) {
  return Array.from({ length: count }, (_, i) => ({ id: `${i}`, x: at, y: at, z: at, rw: 1 }))
}

/** Returns a graph in 3D of nodes without links. */
function graphOf(nodes) {
  return { nodes, links: [], dimensions: 3, shelf: 'driven' }
}

test('results that a replaced run had already sent do not touch the new run', () => {
  const { simulation, starts, calls, answer } = createDriven()
  const nodes = nodesAt(1, 3)
  simulation.start(graphOf(nodesAt(0, 2)), 30)
  simulation.start(graphOf(nodes), 30)
  answer(starts[0], 'tick', 50)
  answer(starts[0], 'end', 50)
  assert.deepEqual(nodes, nodesAt(1, 3))
  assert.deepEqual({ calls, running: simulation.running }, { calls: [], running: true })
  answer(starts[1], 'tick', 2)
  answer(starts[1], 'end', 3)
  assert.deepEqual(nodes, nodesAt(3, 3))
  assert.deepEqual({ calls, running: simulation.running }, { calls: ['tick', 'end'], running: false })
})

test('results that arrive after a stop are ignored', () => {
  const { simulation, starts, calls, answer } = createDriven()
  const nodes = nodesAt(1, 2)
  simulation.start(graphOf(nodes), 30)
  simulation.stop()
  answer(starts[0], 'end', 50)
  assert.deepEqual(nodes, nodesAt(1, 2))
  assert.deepEqual(calls, [])
})
