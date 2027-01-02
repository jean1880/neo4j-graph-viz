import assert from 'node:assert/strict'
import { test } from 'node:test'
import { transformWithOxc } from 'vite'
import { compileScript, parse } from 'vue/compiler-sfc'
import { findBrowser, runJobs } from './browser.mjs'

const components = {
  name: 'components',
  async transform(source, id) {
    if (!id.endsWith('.vue')) return null
    const { descriptor, errors } = parse(source, { filename: id })
    if (errors.length > 0) throw errors[0]
    const { content } = compileScript(descriptor, { id, inlineTemplate: true })
    return transformWithOxc(content, `${id}.ts`, { lang: 'ts' })
  },
}

const OPTIONS = {
  page: '/tests/pages/viewer.js',
  plugins: [components],
  include: ['@deck.gl/core', '@deck.gl/layers', '@deck.gl/mesh-layers', '@luma.gl/engine', '@nuvek/ui', 'vue'],
}

const STILL = { strayed: 0, cameras: 1, whole: true }

const CASES = {
  'nothing settles in the other mode before its graph is there, and the known nodes wait in place': [
    'switchMode', { early: 0, there: [3], moved: 0, fixed: 1000 },
  ],
  'a graph whose mode was left on arrival does not settle in the other one': [
    'switchOnArrival', { early: 0, moved: 0 },
  ],
  'a late reply for a mode that was left again is not shown': ['switchTwice', { moved: 0, flat: true, dimensions: 2 }],
  'known nodes stay when the mode changes during a settle': ['switchDuringSettle', { moved: 0, fixed: 1000 }],
  'hiding and showing types starts no settle and moves nothing, also during one': [
    'hideDuringSettle', { started: 0, hidden: 0, shown: 0, later: 0, fixed: 1010 },
  ],
  'a type that is hidden from the start settles with the others': ['showLater', { nodes: 1000, started: 0, moved: 0 }],
  'known nodes stay when another table is chosen, also during a settle': [
    'chooseTables', { fresh: [505, 0], back: [505, 500], first: 0, again: [505, 505], second: 0 },
  ],
  'known nodes stay when the graph is refreshed during a settle': [
    'refreshDuringSettle', { moved: 0, fixed: 1000, nodes: 1010 },
  ],
  'known nodes stay when a search comes and goes during a settle': ['searchDuringSettle', { moved: 0, fixed: 1000 }],
  'known nodes stay when the viewer is closed and opened again': ['comeBack', { alone: 0, moved: 0, loose: 0 }],
  'no picture of a refresh moves a known node or the camera in 2D': [
    'flatRefresh', { fitted: STILL, chosen: STILL, kept: true, nodes: 1010 },
  ],
  'no picture of a refresh moves a known node or the camera in 3D': [
    'deepRefresh', { fitted: STILL, chosen: STILL, kept: true, nodes: 1010 },
  ],
  'a mode is fitted on the first visit and after that shown as the user left it': [
    'roundTrip',
    {
      first: { waiting: STILL, fits: [true, true] },
      back: { ...STILL, kept: true },
      again: { ...STILL, kept: true },
    },
  ],
  'a graph the page does not know is fitted, unless the user is moving the camera': [
    'unknownGraph', { free: { changed: true, fits: true }, cameras: 1, kept: true },
  ],
  'a search stays as it is through a refresh, and known nodes are back at once when it ends': [
    'searchInPlace', { refreshed: STILL, strayed: 0 },
  ],
  'a refresh goes on from where an unfinished settle had the nodes': [
    'refreshUnfinished', { strayed: 0, kept: true, fixed: 0 },
  ],
  'a known table is in place and fitted from its first picture': [
    'tableInPlace', { strayed: 0, fits: [true, true] },
  ],
  'a graph of another source is shown fitted and in its own places, also during a settle or a search': [
    'otherSource', { settling: { strayed: 0, fits: true }, searching: { strayed: 0, fits: true } },
  ],
  'the wait for a new layout ends when the viewer is closed, also when the refusal comes later': [
    'closeDuringWait', { counting: 30, closed: 0, later: 0, refused: 0 },
  ],
}

test('the viewer', async (t) => {
  const browser = findBrowser()
  if (!browser) return t.skip('no Chrome or Chromium is installed')
  const names = Object.values(CASES).map(([name]) => name)
  const { results, errors } = await runJobs(browser, [...names, 'slideDuringSettle'], OPTIONS)
  t.diagnostic(JSON.stringify(results))
  for (const [title, [name, expected]] of Object.entries(CASES)) {
    await t.test(title, () => assert.deepEqual(results[name], expected))
  }
  await t.test('a slider moves everything, also during a settle, and that picture stays', () => {
    const { moved, fixed, later } = results.slideDuringSettle
    assert.ok(moved > 10, `moved ${moved}`)
    assert.deepEqual({ fixed, later }, { fixed: 0, later: 0 })
  })
  await t.test('no error goes unhandled', () => assert.deepEqual(errors, []))
})
