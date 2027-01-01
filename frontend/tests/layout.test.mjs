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
        settle.resolve(JSON.parse(body))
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

test('the browser layout', async (t) => {
  const browser = findBrowser()
  if (!browser) return t.skip('no Chrome or Chromium is installed')
  const answer = await runJobs(browser, [
    ['compareForces', { nodes: 40000, clustered: true, exact: true }],
    ['compareForces', { nodes: 60000, clustered: false }],
    ['compareForces', { nodes: 60000, clustered: true }],
    ['settle', { nodes: 8000, clustered: true }],
    ['supersede'],
  ])
  if (answer.missing) return t.skip(answer.missing)
  assert.equal(answer.error, undefined)
  const [control, spread, clustered, settled, replaced] = answer.results
  t.diagnostic(JSON.stringify(answer.results))

  await t.test('the exact method agrees with the reference', () => {
    assert.ok(control.rms < 0.001, `rms ${control.rms}`)
  })
  for (const [name, found] of Object.entries({ spread, clustered })) {
    await t.test(`60,000 ${name} nodes get the forces of all pairs`, () => {
      assert.ok(found.rms < RMS_TOLERANCE, `rms ${found.rms}`)
      assert.ok(found.p99 < P99_TOLERANCE, `p99 ${found.p99}`)
    })
  }
  await t.test('a graph packed into a few places settles', () => {
    assert.ok(settled.finite)
    assert.ok(settled.extent < 100_000, `extent ${settled.extent}`)
    assert.ok(settled.lastMove < 20, `last move ${settled.lastMove}`)
  })
  await t.test('a newer load replaces a run under way', () => {
    assert.equal(replaced.old, null)
    assert.equal(replaced.freshLength, 1500)
  })
})
