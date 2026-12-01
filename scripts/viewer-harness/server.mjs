/**
 * Dev-only static server for the viewer harness.
 *
 * It serves the plugin exactly the way the DSH node half does — the client half
 * at `/dsh-plantuml/client.js`, the render core at `/dsh-plantuml/core.js` and
 * the engine plus standard library under `/dsh-plantuml/` — so a headless
 * browser can drive the real bundle without a DSH instance.
 *
 * `engine.json` deliberately 404s: the client then falls back to the legacy
 * unversioned engine path, which is the branch this harness wants to exercise.
 *
 * @example PLUGIN_DIR=../.. node server.mjs
 */
import http from 'node:http'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.resolve(process.env.PLUGIN_DIR ?? path.join(HERE, '../..'))
const PORT = Number(process.env.PORT ?? 8899)

const MIME = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
}

/** Map a request path onto a file inside the plugin checkout. */
function resolveFile(pathname) {
  if (pathname.startsWith('/dsh-plantuml/')) {
    const rest = pathname.slice('/dsh-plantuml/'.length)
    if (rest === 'client.js') return path.join(PLUGIN, 'lib/client.js')
    if (rest === 'core.js') return path.join(PLUGIN, 'core/core.js')
    return path.join(PLUGIN, 'vendor', rest)
  }
  if (pathname === '/' || pathname === '/index.html') return path.join(HERE, 'harness.html')
  return path.join(HERE, pathname.slice(1))
}

const server = http.createServer(async (request, response) => {
  const pathname = new URL(request.url, 'http://localhost').pathname
  try {
    const file = resolveFile(pathname)
    const body = await readFile(file)
    response.writeHead(200, {
      'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
      'cache-control': 'no-store',
    })
    response.end(body)
  } catch {
    response.writeHead(404, { 'content-type': 'text/plain' })
    response.end('not found')
  }
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`viewer harness: http://127.0.0.1:${PORT}/ (plugin: ${PLUGIN})`)
})
