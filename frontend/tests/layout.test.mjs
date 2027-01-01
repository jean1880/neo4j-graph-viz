import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer as createVite } from 'vite'

const LIMIT_MS = 240_000
const RMS_TOLERANCE = 0.03
const P99_TOLERANCE = 0.06
const BROWSERS = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']
const PAGE = '<!doctype html><script type="module" src="/tests/pages/layout.js"></script>'

/** Finds an installed Chrome or Chromium, or the one named in CHROME_PATH. */
function findBrowser() {
  const folders = (process.env.PATH ?? '').split(delimiter)
  const named = BROWSERS.flatMap((name) => folders.map((folder) => join(folder, name)))
  return [process.env.CHROME_PATH, ...named].find((path) => {
    try {
      accessSync(path, constants.X_OK)
      return true
    } catch {
      return false
    }
  })
}

/** Runs the jobs in a headless browser on a software adapter and returns what the page posts. */
async function runJobs(browser, jobs) {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const profile = await mkdtemp(join(tmpdir(), 'layout-test-'))
  const vite = await createVite({
    root,
    configFile: false,
    appType: 'custom',
    logLevel: 'error',
    cacheDir: join(profile, 'vite'),
    optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  })
  let settle
  const posted = new Promise((resolve, reject) => (settle = { resolve, reject }))
  const server = createServer((req, res) => {
    if (req.url === '/') return res.setHeader('content-type', 'text/html').end(PAGE)
    if (req.url === '/jobs') return res.end(JSON.stringify(jobs))
    if (req.url === '/result') {
      let body = ''
      req.on('data', (part) => (body += part))
      req.on('end', () => {
        res.end()
        try {
          settle.resolve(JSON.parse(body))
        } catch (err) {
          settle.reject(err)
        }
      })
      return
    }
    vite.middlewares(req, res)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const env = { ...process.env }
  delete env.DISPLAY
  delete env.WAYLAND_DISPLAY
  const child = spawn(
    browser,
    [
      '--headless=new',
      '--no-first-run',
      '--enable-unsafe-webgpu',
      '--enable-unsafe-swiftshader',
      '--use-webgpu-adapter=swiftshader',
      `--user-data-dir=${join(profile, 'browser')}`,
      `http://127.0.0.1:${server.address().port}/`,
    ],
    { env, stdio: 'ignore' },
  )
  const closed = new Promise((resolve) => child.once('close', resolve))
  child.once('error', settle.reject)
  closed.then(() => settle.reject(new Error('the browser closed early')))
  const timer = setTimeout(() => settle.reject(new Error('the page did not answer')), LIMIT_MS)
  try {
    return await posted
  } finally {
    clearTimeout(timer)
    child.kill()
    await closed
    server.closeAllConnections()
    server.close()
    await vite.close()
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

/** Asserts that a measurement is a real number within the limits; the page sends NaN as null. */
function within(name, value, least, most) {
  assert.ok(Number.isFinite(value) && value >= least && value <= most, `${name} ${value}`)
}

/** Asserts that forces differ from the reference by no more than the tree may. */
function closeForces(found) {
  within('rms', found.rms, 0, RMS_TOLERANCE)
  within('p99', found.p99, 0, P99_TOLERANCE)
}

/** Asserts that forces match the reference. */
function sameForces(found) {
  within('rms', found.rms, 0, 0.001)
}

/** Asserts that a layout stayed finite, spread out in its own dimensions and came to rest. */
function settled(found, { dimensions }) {
  assert.ok(found.finite)
  assert.equal(found.depth > 1, dimensions === 3, `depth ${found.depth}`)
  within('extent', found.extent, 10, 100_000)
  within('last move', found.lastMove, 1e-6, 20)
}

/** Asserts that a worker ended with every node in place and no buffers left, and named its run in every result. */
function finished({ made, live, length, finite, runs }) {
  assert.deepEqual({ live, length, finite, runs }, { live: 0, length: 3000, finite: true, runs: [7] })
  assert.ok(made > 0)
}

/** Asserts that two groups pulled together from 1,000 on either side stayed between them. */
function together({ finite, extent }) {
  assert.ok(finite)
  within('extent', extent, 0, 1100)
}

/** Asserts that a run failed for its positions, kept the good ones and did not spoil the next load. */
function rejected({ failure, kept, next }) {
  assert.match(String(failure), /diverged/)
  assert.deepEqual({ kept, next }, { kept: true, next: null })
}

/** Asserts that a run gave up on a slow card soon and with usable positions. */
function handedOver({ failure, steps, kept, finite }) {
  assert.match(String(failure), /too slow/)
  assert.deepEqual({ kept, finite }, { kept: 180_000, finite: true })
  within('steps', steps.length, 10, 100)
}

const CASES = {
  'the exact method agrees with the reference': [
    'compareForces', { nodes: 40000, clustered: true, exact: true }, sameForces,
  ],
  'the exact method may split its work anywhere': [
    'compareForces', { nodes: 3000, clustered: false, exact: true, firstStep: 1000 }, sameForces,
  ],
  '60,000 spread nodes get the forces of all pairs': [
    'compareForces', { nodes: 60000, clustered: false }, closeForces,
  ],
  '60,000 clustered nodes get the forces of all pairs': [
    'compareForces', { nodes: 60000, clustered: true }, closeForces,
  ],
  'the tree may split its work anywhere': [
    'compareForces', { nodes: 3000, clustered: false, firstStep: 1000 }, closeForces,
  ],
  'nodes of one size get the forces of all pairs': [
    'compareForces', { nodes: 20000, clustered: true, radius: 5 }, closeForces,
  ],
  'a graph packed into a few places settles': ['settle', { nodes: 8000, clustered: true }, settled],
  'a graph packed into one place settles': ['settle', { nodes: 8000, coincident: true }, settled],
  'a graph with more links than its springs can bear settles': ['dense', { nodes: 2000 }, together],
  'a graph with more links than its springs can bear settles with the exact method': [
    'dense', { nodes: 2000, exact: true }, together,
  ],
  'a position that is not a number is never returned': ['diverge', { nodes: 9000, spoiled: 'NaN' }, rejected],
  'a position beyond all reach is never returned': ['diverge', { nodes: 9000, spoiled: '1e15' }, rejected],
  'the exact method never returns a position that is not a number': [
    'diverge', { nodes: 3000, spoiled: 'NaN', exact: true }, rejected,
  ],
  'a node alone in its cell does not push itself': [
    'alone', {}, ({ lone, other }) => {
      assert.equal(lone, 0)
      within('other', other, 1e-3, 1e4)
    },
  ],
  'a newer load replaces a run with a step on the card': [
    'supersede', {}, ({ before, old, length, finite, apart }) => {
      assert.deepEqual(before, { steps: 1, ended: false })
      assert.deepEqual({ old, length, finite }, { old: null, length: 1500, finite: true })
      within('apart', apart, 0, 1e-3)
    },
  ],
  'graphs of zero, one and two nodes stay whole': [
    'tiny', {}, ({ found }) => {
      assert.deepEqual(found, [0, 1, 2, 0, 1, 2].map((nodes) => ({ nodes, length: nodes * 3, finite: true })))
    },
  ],
  'nodes in one place part without bursting': [
    'burst', { nodes: 20000 }, ({ extent, places }) => {
      within('extent', extent, 100, 20_000)
      within('places', places, 19_000, 20_000)
    },
  ],
  'nodes in one place only collide when repulsion is off': [
    'burst', { nodes: 20000, distanceMax: 0 }, ({ extent }) => within('extent', extent, 100, 3000),
  ],
  'a node almost on top of a group is not flung away': [
    'beside', { gap: 1e-10, distanceMax: 480 }, ({ extent }) => within('extent', extent, 1000, 100_000),
  ],
  'a node on top of a group for all that counts stays finite': [
    'beside', { gap: 2e-19,distanceMax: 480 }, ({ extent }) => within('extent', extent, 1000, 100_000),
  ],
  'a node almost on top of a group stays near without repulsion': [
    'beside', { gap: 5e-7, distanceMax: 0 }, ({ extent }) => within('extent', extent, 1000, 2000),
  ],
  'unusable numbers are refused': [
    'refuse', { nodes: 100 }, ({ failures }) => {
      assert.equal(Object.keys(failures).length, 8)
      for (const [name, failure] of Object.entries(failures)) assert.match(String(failure), /too large/, name)
    },
  ],
  'the widest graph that is accepted stays finite': [
    'widest', { nodes: 20000 }, ({ extent }) => within('extent', extent, 1e11, 1e13),
  ],
  'one spoiled node leaves the others their forces': [
    'spoil', { nodes: 20000 }, ({ share }) => within('share', share, 0.95, 1.05),
  ],
  'a graph beyond the binding limit is refused': [
    'outgrow', { nodes: 20000, limits: { maxStorageBufferBindingSize: 300_000 } }, ({ failure, live }) => {
      assert.match(String(failure), /more than the device allows/)
      assert.equal(live, 0)
    },
  ],
  'a load that fails halfway through the tree frees what it made': [
    'outgrow', { nodes: 20000, failAt: 13 }, ({ failure, made, live }) => {
      assert.match(String(failure), /out of memory/)
      assert.deepEqual({ made, live }, { made: 13, live: 0 })
    },
  ],
  'a graph with too many nodes for one pass is refused': [
    'outgrow', { nodes: 20000, limits: { maxComputeWorkgroupsPerDimension: 50 } }, ({ failure, live }) => {
      assert.match(String(failure), /more than one pass/)
      assert.equal(live, 0)
    },
  ],
  'work the device refuses later fails the run but not the next': [
    'refusedLate', { nodes: 20000 }, ({ failure, next }) => {
      assert.match(String(failure), /gpu layout/)
      assert.equal(next, null)
    },
  ],
  'a released graph leaves nothing behind': [
    'free', { nodes: 20000 }, ({ made, live, kept }) => {
      assert.deepEqual({ live, kept }, { live: 0, kept: 0 })
      assert.ok(made > 0)
    },
  ],
  'a failed start destroys its device': [
    'failCreate', {}, ({ created, destroyed }) => {
      assert.deepEqual({ created, destroyed }, { created: false, destroyed: 1 })
    },
  ],
  'a lost device refuses new graphs': [
    'loadWhenLost', {}, ({ failure }) => assert.match(String(failure), /device lost/),
  ],
  'the tree takes over above 15,000 nodes': [
    'choose', {}, ({ trees }) => assert.deepEqual(trees, { 15000: false, 15001: true }),
  ],
  'the first step covers only part of the nodes': [
    'choose', {}, ({ steps }) => assert.deepEqual(steps, { 15000: 4096, 15001: 8192 }),
  ],
  'tree steps shrink and the build goes alone on a slow card': [
    'pace', { nodes: 60000, ticks: 3, build: 30, each: 0.01 }, ({ failure, steps }) => {
      assert.equal(failure, null)
      const builds = steps.filter((step) => step.built)
      assert.deepEqual(builds.map(({ count }) => count), [8192, 0, 0])
      const settled = steps.slice(5).filter((step) => !step.built)
      within('longest step', Math.max(...settled.map(({ took }) => took)), 1, 16)
      const covered = steps.reduce((sum, { count }) => sum + count, 0)
      assert.equal(covered, 180_000)
    },
  ],
  'tree steps stay large and keep the build on a card that is fast enough': [
    'pace', { nodes: 60000, ticks: 3, build: 2, each: 0.0015 }, ({ failure, steps }) => {
      assert.equal(failure, null)
      assert.deepEqual(steps.filter(({ start }) => start === 0).map(({ built, count }) => [built, count]), Array(3).fill([true, 8192]))
      assert.equal(steps.length, 24)
    },
  ],
  'tree steps grow back after one slow step': [
    'pace', { nodes: 60000, ticks: 2, build: 2, each: 0.0015, odd: { 2: 80 } }, ({ failure, steps }) => {
      assert.equal(failure, null)
      assert.deepEqual(steps.slice(2, 6).map(({ count }) => count), [8192, 768, 8192, 8192])
    },
  ],
  'a card that is slow at the smallest step is left to the CPU': [
    'pace', { nodes: 60000, ticks: 3, build: 30, each: 0.1 }, handedOver,
  ],
  'a card that is slow to build the tree is left to the CPU': [
    'pace', { nodes: 60000, ticks: 20, build: 150, each: 0.0015 }, handedOver,
  ],
  'a card that is slow at comparing pairs is left to the CPU': [
    'pace', { nodes: 15000, ticks: 3, each: 0.1, exact: true }, ({ failure }) => assert.match(String(failure), /too slow/),
  ],
  'a slow last slice does not shrink the steps': [
    'resize', { nodes: 5000, stepNodes: 4096, times: [4, 40] }, (found) => {
      assert.equal(found.left, 0)
      assert.equal(found.stepNodes, 4096)
    },
  ],
  'a slow step over the whole graph shrinks the next': [
    'resize', { nodes: 5000, stepNodes: 16384, times: [40] }, (found) => assert.equal(found.stepNodes, 512),
  ],
  'the worker frees the card when it has finished': ['work', { nodes: 1000 }, finished],
  'the worker frees the card when it is stopped': ['work', { nodes: 1000, stop: true }, finished],
  'the worker sends a single node straight back': [
    'work', { nodes: 1 }, ({ length, finite, runs, results }) => {
      assert.deepEqual({ length, finite, runs, results }, { length: 3, finite: true, runs: [7], results: 1 })
    },
  ],
  'the worker lays out on the CPU what the card refuses': [
    'work', { nodes: 300, spoiled: 'NaN' }, ({ length, finite, live, runs }) => {
      assert.deepEqual({ length, finite, live, runs }, { length: 900, finite: true, live: 0, runs: [7] })
    },
  ],
  'the worker goes on from the last good positions when the card returns useless ones': [
    'work', { nodes: 1000, linked: true, goodResults: 3 }, (found) => {
      finished(found)
      within('share of the way from the start', found.fromGood / found.fromStart, 0, 0.5)
      within('results', found.results, 70, 89)
    },
  ],
  'the worker lays out an infinite position on the CPU': [
    'work', { nodes: 300, spoiled: 'Infinity' }, ({ length, finite }) => {
      assert.deepEqual({ length, finite }, { length: 900, finite: true })
    },
  ],
}

const IN_3D = {
  'the exact method agrees with the reference': { nodes: 20000 },
  'the exact method may split its work anywhere': {},
  '60,000 spread nodes get the forces of all pairs': {},
  '60,000 clustered nodes get the forces of all pairs': {},
  'the tree may split its work anywhere': {},
  'nodes of one size get the forces of all pairs': {},
  'a graph packed into a few places settles': { nodes: 3000 },
  'a graph packed into one place settles': { nodes: 3000 },
  'nodes in one place part without bursting': {},
  'nodes in one place only collide when repulsion is off': {},
  'a node almost on top of a group is not flung away': {},
  'a node on top of a group for all that counts stays finite': {},
  'a node almost on top of a group stays near without repulsion': {},
  'the widest graph that is accepted stays finite': {},
  'one spoiled node leaves the others their forces': {},
  'a graph with more links than its springs can bear settles': {},
  'a graph with more links than its springs can bear settles with the exact method': {},
  'a node alone in its cell does not push itself': {},
}
for (const [title, changes] of Object.entries(IN_3D)) {
  const [name, options, check] = CASES[title]
  CASES[`${title} in 3D`] = [name, { ...options, ...changes, dimensions: 3 }, check]
}

test('the browser layout', async (t) => {
  const browser = findBrowser()
  if (!browser) return t.skip('no Chrome or Chromium is installed')
  const jobs = Object.entries(CASES).map(([title, [name, options]]) => [title, name, options])
  const answer = await runJobs(browser, jobs)
  if (answer.missing) return t.skip(answer.missing)
  assert.equal(answer.error, undefined)
  t.diagnostic(JSON.stringify(answer.results))
  for (const [title, [, options, check]] of Object.entries(CASES)) {
    await t.test(title, () => {
      const found = answer.results[title]
      assert.equal(found.error, undefined)
      check(found, options)
    })
  }
})
