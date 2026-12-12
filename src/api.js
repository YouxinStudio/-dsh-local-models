/**
 * The settings page's data source.
 *
 * Registered as a prefix route under `/api/local-models`. Because that prefix is
 * longer than the kernel's own `/api`, longest-prefix dispatch runs this handler
 * *before* the connection service's admission check, so the same fence is
 * applied here: loopback host only, no cross-site fetches, and an
 * Origin/Referer that matches the Host authority when the browser sends one.
 *
 * @module dsh-local-models/src/api
 */
import crypto from 'node:crypto'

import { importZip } from './zip.js'
import { listModels } from './openai.js'

const LOOPBACK = new Set(['127.0.0.1', '[::1]', '::1', 'localhost'])
const MAX_BODY = 1024 * 1024

function authorityOf(value, defaultScheme) {
  if (typeof value !== 'string' || value.trim() === '') return null
  let url
  try {
    url = new URL(value.includes('://') ? value.trim() : `${defaultScheme ?? 'http'}://${value.trim()}`)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  const port = url.port === '' ? (url.protocol === 'https:' ? '443' : '80') : url.port
  return { scheme: url.protocol.replace(':', ''), hostname: url.hostname.toLowerCase(), port }
}

/** The structural fence, mirrored from the kernel's `isTrustedApiRequest`. */
export function rejectionFor(req) {
  const host = authorityOf(req.headers.host, 'http')
  if (host === null || !LOOPBACK.has(host.hostname)) return 403
  if (String(req.headers['sec-fetch-site'] ?? '').toLowerCase() === 'cross-site') return 403
  for (const header of ['origin', 'referer']) {
    const raw = req.headers[header]
    if (typeof raw !== 'string' || raw.trim() === '') continue
    const authority = authorityOf(raw.trim())
    if (authority === null) return 403
    if (authority.hostname !== host.hostname || authority.port !== host.port) return 403
  }
  return undefined
}

function send(res, status, payload) {
  const body = JSON.stringify(payload ?? {})
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.byteLength
    if (size > MAX_BODY) throw new Error('请求体太大')
    chunks.push(Buffer.from(chunk))
  }
  if (chunks.length === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new Error('请求体不是合法 JSON')
  }
}

/**
 * Build the route handler.
 *
 * @param {object} deps
 * @param {object} deps.store settings store
 * @param {object} deps.engine runtime manager
 * @param {object} deps.appBridge phone-app bridge
 * @param {object} deps.adapter the LLM adapter (model cache refresh)
 * @param {(message: string) => void} [deps.log]
 */
export function createApi(deps) {
  const { store, engine, appBridge, adapter } = deps

  const state = () => {
    const document = store.get()
    return {
      endpoints: document.endpoints.map(endpoint => ({
        id: endpoint.id,
        name: endpoint.name,
        baseURL: endpoint.baseURL,
        hasKey: endpoint.apiKey !== '',
        contextWindow: endpoint.contextWindow,
        enabled: endpoint.enabled,
        models: endpoint.models,
        lastProbeAt: endpoint.lastProbeAt,
        source: endpoint.source,
      })),
      engine: { ...document.engine, ...engine.view() },
      app: { ...document.app, available: appBridge.available },
      routes: [
        { id: 'local', label: '本地服务' },
        { id: 'local-engine', label: '内置引擎' },
        { id: 'local-app', label: '手机 App' },
      ],
      modelsDir: engine.listModels().length,
    }
  }

  return async function handle(req, res) {
    const rejection = rejectionFor(req)
    if (rejection !== undefined) {
      res.writeHead(rejection, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('forbidden')
      return
    }
    const url = new URL(req.url ?? '/', 'http://localhost')
    const action = url.pathname.replace(/^\/api\/local-models\/?/, '').replace(/\/+$/, '')
    try {
      if (req.method === 'GET' && (action === '' || action === 'state')) {
        send(res, 200, state())
        return
      }
      if (req.method !== 'POST') {
        send(res, 405, { error: '只支持 GET /state 和 POST 动作' })
        return
      }
      const body = await readJson(req)

      switch (action) {
        case 'probe': {
          const baseURL = String(body.baseURL ?? '').trim()
          if (baseURL === '') throw new Error('需要 baseURL')
          const models = await listModels(baseURL.replace(/\/+$/, ''), body.apiKey)
          send(res, 200, { baseURL, models })
          return
        }
        case 'endpoint': {
          const baseURL = String(body.baseURL ?? '').trim().replace(/\/+$/, '')
          if (baseURL === '') throw new Error('需要 baseURL')
          let models = Array.isArray(body.models) ? body.models.map(String) : []
          let probeError = ''
          try {
            models = (await adapter.rememberModels({ id: body.id ?? 'probe', baseURL, apiKey: body.apiKey ?? '' }))
              .map(model => model.id)
          } catch (error) {
            probeError = String(error?.message ?? error)
          }
          const saved = store.update(draft => {
            const existing = draft.endpoints.find(entry => entry.baseURL === baseURL || (body.id !== undefined && entry.id === body.id))
            const row = {
              id: existing?.id ?? crypto.randomUUID(),
              name: String(body.name ?? existing?.name ?? baseURL),
              baseURL,
              apiKey: typeof body.apiKey === 'string' ? body.apiKey : (existing?.apiKey ?? ''),
              contextWindow: Number(body.contextWindow) > 0 ? Number(body.contextWindow) : (existing?.contextWindow ?? 8192),
              enabled: true,
              models,
              lastProbeAt: new Date().toISOString(),
              source: String(body.source ?? existing?.source ?? 'manual'),
            }
            if (existing === undefined) draft.endpoints.push(row)
            else Object.assign(existing, row)
          })
          send(res, 200, { ...state(), saved: saved.endpoints.length, probeError })
          return
        }
        case 'endpoint/delete': {
          store.update(draft => {
            draft.endpoints = draft.endpoints.filter(entry => entry.id !== body.id)
          })
          send(res, 200, state())
          return
        }
        case 'endpoint/toggle': {
          store.update(draft => {
            const entry = draft.endpoints.find(candidate => candidate.id === body.id)
            if (entry !== undefined) entry.enabled = body.enabled !== false
          })
          send(res, 200, state())
          return
        }
        case 'import': {
          const result = await importZip(String(body.zipPath ?? ''))
          send(res, 200, { ...state(), imported: result })
          return
        }
        case 'engine/install': {
          const binary = await engine.installRuntime(message => engine.record(message))
          send(res, 200, { ...state(), binary })
          return
        }
        case 'engine/start': {
          await engine.ensureRunning(String(body.modelId ?? ''))
          send(res, 200, state())
          return
        }
        case 'engine/stop': {
          await engine.stop()
          send(res, 200, state())
          return
        }
        case 'engine/settings': {
          store.update(draft => {
            if (Number(body.port) > 0) draft.engine.port = Number(body.port)
            if (Number(body.threads) >= 0) draft.engine.threads = Number(body.threads)
            if (Number(body.contextSize) >= 256) draft.engine.contextSize = Number(body.contextSize)
          })
          send(res, 200, state())
          return
        }
        case 'app': {
          store.update(draft => {
            if (typeof body.enabled === 'boolean') draft.app.enabled = body.enabled
            if (typeof body.target === 'string') draft.app.target = body.target
            if (Number(body.timeoutMs) > 0) draft.app.timeoutMs = Number(body.timeoutMs)
          })
          send(res, 200, state())
          return
        }
        default:
          send(res, 404, { error: `未知动作 ${action}` })
      }
    } catch (error) {
      send(res, 400, { error: String(error?.message ?? error) })
    }
  }
}
