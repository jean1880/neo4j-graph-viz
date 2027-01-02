import { spawn } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer as createVite } from 'vite'
import { soon } from './deadline.js'

const LIMIT_MS = 900_000
const BROWSERS = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']

/** Finds an installed Chrome or Chromium, or the one named in CHROME_PATH. */
export function findBrowser() {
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

/** Runs the jobs on a page in a headless browser on a software adapter and returns what the page posts. */
export async function runJobs(browser, jobs, { page, plugins = [], include = [] }) {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const profile = await mkdtemp(join(tmpdir(), 'layout-test-'))
  const vite = await createVite({
    root,
    plugins,
    configFile: false,
    appType: 'custom',
    logLevel: 'error',
    cacheDir: join(profile, 'vite'),
    optimizeDeps: { noDiscovery: true, include },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  })
  let settle
  const posted = new Promise((resolve, reject) => (settle = { resolve, reject }))
  const server = createServer((req, res) => {
    if (req.url === '/') {
      const html = `<!doctype html><script type="module" src="${page}"></script>`
      return res.setHeader('content-type', 'text/html').end(html)
    }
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
  await soon('the test server', new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)))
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
      '--use-angle=swiftshader',
      '--use-webgpu-adapter=swiftshader',
      `--user-data-dir=${join(profile, 'browser')}`,
      `http://127.0.0.1:${server.address().port}/`,
    ],
    { env, stdio: 'ignore' },
  )
  const closed = new Promise((resolve) => child.once('close', resolve))
  child.once('error', settle.reject)
  closed.then(() => settle.reject(new Error('the browser closed early')))
  try {
    return await soon('the answer of the page', posted, LIMIT_MS)
  } finally {
    child.kill()
    await soon('the browser to close', closed).catch(() => child.kill('SIGKILL'))
    server.closeAllConnections()
    server.close()
    await vite.close()
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}
