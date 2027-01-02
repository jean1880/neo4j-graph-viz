import assert from 'node:assert/strict'
import { test } from 'node:test'
import { transformWithOxc } from 'vite'
import { compileScript, parse } from 'vue/compiler-sfc'
import { findBrowser, runJobs } from './browser.mjs'

/** Compiles the components, whose templates are part of their scripts here and whose styles are left out. */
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
  include: ['@deck.gl/core', '@deck.gl/layers', '@deck.gl/mesh-layers', '@luma.gl/engine', 'vue'],
}

const CASES = {
  'nothing settles in the other mode before its graph is there, and the known nodes wait in place': [
    'switchMode', { early: 0, there: [3], moved: 0, fixed: 1000 },
  ],
  'a graph whose mode was left on arrival does not settle in the other one': [
    'switchOnArrival', { early: 0, moved: 0 },
  ],
  'a late reply for a mode that was left again is not shown': ['switchTwice', { moved: 0, flat: true, dimensions: 2 }],
  'known nodes stay when the mode changes during a settle': ['switchDuringSettle', { moved: 0, fixed: 1000 }],
  'known nodes stay when types are hidden and shown, also during a settle': [
    'hideDuringSettle', { hidden: 0, shown: 0, again: 0, loose: 0, later: 0, nodes: 1010 },
  ],
  'known nodes stay when the graph is refreshed during a settle': [
    'refreshDuringSettle', { moved: 0, fixed: 1000, nodes: 1010 },
  ],
  'known nodes stay when a search comes and goes during a settle': ['searchDuringSettle', { moved: 0, fixed: 1000 }],
  'known nodes stay when the viewer is closed and opened again': ['comeBack', { alone: 0, moved: 0, loose: 0 }],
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
