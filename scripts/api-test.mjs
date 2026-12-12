/**
 * Settings-API self-test: drives the route handler with a fake engine so the
 * settings page contract is checked without a running harness.
 *
 *   node scripts/api-test.mjs
 */
import { createApi } from '../src/api.js'
import { Store } from '../src/store.js'

let failures = 0
function check(name, condition, detail = '') {
  if (condition) console.log(`ok   ${name}`)
  else {
    failures += 1
    console.log(`FAIL ${name}${detail === '' ? '' : ` — ${detail}`}`)
  }
}

const store = new Store()
const engine = {
  status: { state: 'idle' },
  listModels: () => [{ id: 'a.gguf', name: 'a', size: '1MB' }],
  view: () => ({ state: 'idle', installed: false, models: engine.listModels(), logs: [] }),
  record: () => {},
  ensureRunning: async id => `http://127.0.0.1:8099/v1`,
  stop: async () => {},
  binary: () => undefined,
  installRuntime: async () => '/tmp/llama-server',
}
const appBridge = { available: false, listModels: () => [] }
const adapter = { rememberModels: async () => [{ id: 'm' }] }

const handler = createApi({ store, engine, appBridge, adapter })

function fakeRequest(method, path, body, headers = {}) {
  const payload = body === undefined ? '' : JSON.stringify(body)
  const source = new Response(payload)
  return {
    method,
    url: path,
    headers: { host: '127.0.0.1:3080', ...headers },
    async *[Symbol.asyncIterator]() {
      if (payload !== '') yield Buffer.from(payload)
    },
    source,
  }
}

function fakeResponse() {
  const out = { status: 0, headers: {}, body: '' }
  return {
    out,
    writeHead(status, headers) {
      out.status = status
      out.headers = headers
    },
    end(text) {
      out.body = text ?? ''
    },
  }
}

async function call(method, path, body, headers) {
  const res = fakeResponse()
  await handler(fakeRequest(method, path, body, headers), res)
  let json
  try {
    json = JSON.parse(res.out.body)
  } catch {
    json = undefined
  }
  return { status: res.out.status, json, text: res.out.body }
}

const state = await call('GET', '/api/local-models/state')
check('state answers 200', state.status === 200, String(state.status))
check('state lists routes', Array.isArray(state.json?.routes) && state.json.routes.length === 3)
check('state reports engine view', state.json?.engine?.installed === false)
check('state lists imported models', state.json?.engine?.models?.length === 1)

const blocked = await call('GET', '/api/local-models/state', undefined, { host: 'evil.example.com:3080' })
check('rejects non-loopback host', blocked.status === 403, String(blocked.status))

const crossSite = await call('POST', '/api/local-models/engine/stop', {}, { 'sec-fetch-site': 'cross-site' })
check('rejects cross-site fetch', crossSite.status === 403, String(crossSite.status))

const mismatch = await call('GET', '/api/local-models/state', undefined, { origin: 'http://127.0.0.1:9999' })
check('rejects mismatched origin', mismatch.status === 403, String(mismatch.status))

const sameOrigin = await call('GET', '/api/local-models/state', undefined, { origin: 'http://127.0.0.1:3080' })
check('accepts same-origin page', sameOrigin.status === 200, String(sameOrigin.status))

const saved = await call('POST', '/api/local-models/endpoint', { baseURL: 'http://127.0.0.1:9999/v1', name: 'fake' })
check('saves an endpoint', saved.status === 200 && saved.json.endpoints.length === 1, String(saved.status))

const toggled = await call('POST', '/api/local-models/endpoint/toggle', { id: saved.json.endpoints[0].id, enabled: false })
check('toggles an endpoint', toggled.json.endpoints[0].enabled === false)

const removed = await call('POST', '/api/local-models/endpoint/delete', { id: saved.json.endpoints[0].id })
check('removes an endpoint', removed.json.endpoints.length === 0)

const unknown = await call('POST', '/api/local-models/nope', {})
check('unknown action 404s', unknown.status === 404, String(unknown.status))

const app = await call('POST', '/api/local-models/app', { enabled: true })
check('toggles the app bridge', app.json.app.enabled === true)

console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) failed`)
process.exit(failures === 0 ? 0 : 1)
