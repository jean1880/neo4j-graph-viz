import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { soon } from './deadline.js'

const vite = await createServer({
  root: fileURLToPath(new URL('..', import.meta.url)),
  configFile: false,
  appType: 'custom',
  logLevel: 'error',
  optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
})
after(() => vite.close())

const stored = new Map()
let held = null
let version = 'before'
let refusal = { 'retry-after': '2' }

/** A database whose reads wait while `held` is a list, in which they then leave the function that answers them. */
const database = {
  close() {},
  transaction() {
    const transaction = {
      objectStore: () => ({
        get(name) {
          const request = { result: structuredClone(stored.get(name)) }
          const answer = () => request.onsuccess?.()
          if (held) held.push(answer)
          else setTimeout(answer)
          return request
        },
        put(value, name) {
          stored.set(name, structuredClone(value))
          setTimeout(() => transaction.oncomplete?.())
        },
      }),
    }
    return transaction
  },
}

/** Opens the database on a later turn. */
function open() {
  const request = { result: database }
  setTimeout(() => request.onsuccess?.())
  return request
}

console.info = () => {}
globalThis.window = {}
globalThis.location = { origin: 'http://graph.test' }
globalThis.indexedDB = { open }
/** Answers with a stored reply of the server, or refuses a new layout while there is a refusal. */
globalThis.fetch = async (input) => {
  if (refusal && new URL(input).searchParams.get('layout') === 'new') {
    return new Response(null, { status: 429, headers: refusal })
  }
  const dims = new URL(input).searchParams.get('dims')
  const body = await readFile(new URL(`data/steady-${dims}d-${version}.bin`, import.meta.url))
  return new Response(body, { headers: { 'content-type': 'application/octet-stream' } })
}

const { configureGraphApi } = await vite.ssrLoadModule('/src/api.ts')
const { useGraph } = await vite.ssrLoadModule('/src/composables/useGraph.ts')
const { useViewMode } = await vite.ssrLoadModule('/src/composables/useViewMode.ts')
const { DEFAULT_SETTINGS } = await vite.ssrLoadModule('/src/graph/settings.ts')
const { forcesOf, planSettle, shelve } = await vite.ssrLoadModule('/src/graph/steady.ts')

const { data, endWait, error, layoutWait, load, loading, stats } = useGraph()
const mode = useViewMode()
const forces = forcesOf(DEFAULT_SETTINGS[2])

/** Waits until a condition holds. */
async function until(what, holds) {
  let waiting = true
  const poll = async () => {
    while (waiting && !holds()) await new Promise((resolve) => setTimeout(resolve, 5))
  }
  try {
    await soon(what, poll())
  } finally {
    waiting = false
  }
}

/** Starts a refresh whose read of the stored places hangs, switches away and back, and returns it with its read. */
async function abandon(name) {
  configureGraphApi({ baseUrl: `/${name}` })
  mode.set(2)
  version = 'before'
  held = []
  const left = load({ refresh: true })
  await until('the read', () => held.length > 0)
  const [answer] = held
  return { left, answer }
}

/** Switches to the other mode and back, and waits for the graph with more nodes. */
async function comeBack() {
  held = null
  version = 'after'
  mode.set(3)
  const other = load()
  mode.set(2)
  await soon('the graph', load())
  await soon('the dropped request', other)
  assert.equal(data.value.nodes.length, 1010)
}

test('a new layout that comes too soon keeps the graph and counts down the wait', async () => {
  configureGraphApi({ baseUrl: '/early' })
  await soon('the graph', load())
  const shown = data.value
  const counts = stats.value
  await soon('the refusal', load({ newLayout: true }))
  assert.equal(data.value, shown)
  assert.deepEqual([error.value, loading.value, stats.value, layoutWait.value], [null, false, counts, 2])
  await until('the next second', () => layoutWait.value === 1)
  await until('the end of the wait', () => layoutWait.value === 0)
})

test('the wait for a new layout is what the server asks for, within an hour', async () => {
  const inHalfAMinute = new Date(Date.now() + 30_000).toUTCString()
  const cases = [
    [undefined, 10],
    ['0', 0],
    ['30', 30],
    ['-5', 10],
    ['1.5', 10],
    ['soon', 10],
    ['1e309', 10],
    ['86400', 3600],
    ['9'.repeat(400), 3600],
    ['Sun, 06 Nov 1994 08:49:37 GMT', 0],
    ['Fri, 31 Dec 9999 23:59:59 GMT', 3600],
    ['Fri, 99 Dec 9999 99:59:59 GMT', 10],
  ]
  for (const [header, seconds] of cases) {
    refusal = header === undefined ? {} : { 'retry-after': header }
    await soon('the refusal', load({ newLayout: true }))
    assert.equal(layoutWait.value, seconds, `for ${header?.slice(0, 40)}`)
  }
  refusal = { 'retry-after': inHalfAMinute }
  await soon('the refusal', load({ newLayout: true }))
  assert.ok(layoutWait.value > 20 && layoutWait.value <= 30, `waits ${layoutWait.value}`)
  endWait()
  assert.equal(layoutWait.value, 0)
})

test('the wait ends when a new layout succeeds, and not when a refresh does', async () => {
  refusal = { 'retry-after': '30' }
  await soon('the refusal', load({ newLayout: true }))
  await soon('the refresh', load({ refresh: true }))
  assert.ok(layoutWait.value > 20, `waits ${layoutWait.value}`)
  refusal = null
  await soon('the new layout', load({ newLayout: true }))
  assert.equal(error.value, null)
  assert.equal(layoutWait.value, 0)
  await new Promise((resolve) => setTimeout(resolve, 1100))
  assert.equal(layoutWait.value, 0)
})

test('a refresh that was left while it read the stored places changes nothing', async () => {
  const { left, answer } = await abandon('left')
  await comeBack()
  shelve(data.value, forces)
  answer()
  await soon('the refresh', left)
  assert.equal(data.value.nodes.length, 1010)
  const { anchors } = planSettle(data.value, forces)
  assert.equal(anchors?.fixed.reduce((sum, mark) => sum + mark, 0), 1010)
})

test('a refresh that was left does not keep later places from being stored', async () => {
  const name = 'http://graph.test/slow/api/graph?dims=2'
  stored.set(name, { forces, ids: ['old'], numbers: new Float32Array(6) })
  const { left, answer } = await abandon('slow')
  await comeBack()
  await new Promise((resolve) => setTimeout(resolve, 1300))
  answer()
  await soon('the refresh', left)
  shelve(data.value, forces)
  await until('the places', () => stored.get(name).ids.length === 1010)
})
