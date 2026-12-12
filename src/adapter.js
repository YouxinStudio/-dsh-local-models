/**
 * The harness LLM adapter.
 *
 * One adapter instance publishes three routes so the model picker groups them
 * the way a user thinks about them:
 *
 * - `local`        — OpenAI-compatible servers this machine or the LAN answers
 *                    on (MNN Chat's `mnncli serve`, llama.cpp, Ollama, LM Studio,
 *                    a desktop box on the same Wi-Fi).
 * - `local-engine` — GGUF files imported through this plugin, served by the
 *                    llama.cpp runtime the plugin downloaded for itself.
 * - `local-app`    — the on-device chat apps, driven through the phone tools
 *                    (slow, one turn at a time, and only when the harness
 *                    exposes those tools).
 *
 * The adapter is structural: `registerAdapter` validates by calling these
 * methods, so nothing here imports a version-pinned base class.
 *
 * @module dsh-local-models/src/adapter
 */
import { listModels, streamChat, UpstreamError } from './openai.js'

export const ROUTE_LOCAL = 'local-models'
export const ROUTE_ENGINE = 'local-engine'
export const ROUTE_APP = 'local-app'

export const ROUTE_LABELS = {
  [ROUTE_LOCAL]: '本地服务',
  [ROUTE_ENGINE]: '内置引擎',
  [ROUTE_APP]: '手机 App',
}

const SEP = ':'
const LIST_CACHE_MS = 20000

/** Compose the id a picker shows for one endpoint-hosted model. */
export function localModelId(endpointId, modelId) {
  return `${endpointId}${SEP}${modelId}`
}

function splitLocalModelId(id) {
  const text = String(id ?? '')
  const cut = text.indexOf(SEP)
  if (cut <= 0) return { endpointId: text, modelId: '' }
  return { endpointId: text.slice(0, cut), modelId: text.slice(cut + 1) }
}

/** Write harness StreamChunks for one normalized event stream. */
class ChunkWriter {
  constructor() {
    this.next = 0
    this.blocks = new Map()
  }

  /** @returns {Array<object>} chunks to yield for this block opening */
  open(kind) {
    if (this.blocks.has(kind)) return []
    const index = this.next++
    this.blocks.set(kind, { index, kind, text: '', id: '', name: '', args: '' })
    return [{ type: 'block-start', index, blockType: kind }]
  }

  text(delta) {
    if (typeof delta !== 'string' || delta === '') return []
    const chunks = this.open('text')
    const block = this.blocks.get('text')
    block.text += delta
    chunks.push({ type: 'text-delta', index: block.index, text: delta })
    return chunks
  }

  reasoning(delta) {
    if (typeof delta !== 'string' || delta === '') return []
    const block = this.blocks.get('reasoning')
    const chunks = this.open('reasoning')
    block.text += delta
    chunks.push({ type: 'reasoning-delta', index: block.index, text: delta })
    return chunks
  }

  tool(index, id, name, argsDelta) {
    const key = `tool:${index}`
    const chunks = []
    if (!this.blocks.has(key)) {
      const at = this.next++
      this.blocks.set(key, { index: at, kind: 'tool-call', text: '', id: id ?? '', name: name ?? '', args: '' })
      chunks.push({ type: 'block-start', index: at, blockType: 'tool-call' })
    }
    const block = this.blocks.get(key)
    if (typeof id === 'string' && id !== '') block.id = id
    if (typeof name === 'string' && name !== '') block.name = name
    if (typeof argsDelta === 'string' && argsDelta !== '') block.args += argsDelta
    chunks.push({
      type: 'tool-call-delta',
      index: block.index,
      id: block.id,
      ...(block.name === '' ? {} : { name: block.name }),
      argumentsDelta: typeof argsDelta === 'string' ? argsDelta : '',
    })
    return chunks
  }

  /** Close every open block in index order. */
  close() {
    const chunks = []
    for (const block of [...this.blocks.values()].sort((a, b) => a.index - b.index)) {
      if (block.kind === 'text' && block.text !== '') {
        chunks.push({ type: 'block-end', index: block.index, block: { type: 'text', text: block.text } })
      } else if (block.kind === 'reasoning' && block.text !== '') {
        chunks.push({ type: 'block-end', index: block.index, block: { type: 'reasoning', text: block.text } })
      } else if (block.kind === 'tool-call' && block.name !== '') {
        chunks.push({
          type: 'block-end',
          index: block.index,
          block: {
            type: 'tool-call',
            id: block.id,
            name: block.name,
            arguments: block.args === '' ? '{}' : block.args,
          },
        })
      }
    }
    return chunks
  }
}

export class LocalModelsAdapter {
  /**
   * @param {object} deps
   * @param {() => object} deps.store read the settings document
   * @param {object} deps.engine the bundled llama.cpp runtime manager
   * @param {object} deps.appBridge the phone-app bridge
   * @param {(message: string) => void} [deps.warn]
   */
  constructor(deps) {
    this.deps = deps
    this.cache = new Map()
    this.usageBySession = new Map()
  }

  providerInfo(provider) {
    return { id: provider, name: ROUTE_LABELS[provider] ?? provider }
  }

  /**
   * A fully resolved policy (the backoff scheduler reads the delay fields off
   * the top level, not nested under `backoff`).
   */
  providerRetryPolicy() {
    return Object.freeze({
      mode: 'normal',
      maxRetries: 1,
      retryableCodes: Object.freeze(['EMPTY_RESPONSE', 'SERVER', 'TIMEOUT', 'TRANSPORT']),
      initialDelayMs: 700,
      maxDelayMs: 6000,
      jitterRatio: 0.2,
    })
  }

  async listModels(provider) {
    const state = this.deps.store()
    if (provider === ROUTE_ENGINE) {
      const models = this.deps.engine.listModels()
      return models.map(model => ({
        provider,
        id: model.id,
        name: model.name,
        description: model.description,
        inputModalities: ['text'],
      }))
    }
    if (provider === ROUTE_APP) {
      return this.deps.appBridge.listModels().map(model => ({ provider, ...model }))
    }
    const rows = []
    for (const endpoint of state.endpoints) {
      if (endpoint.enabled === false) continue
      let ids = endpoint.models
      const cached = this.cache.get(endpoint.id)
      if (cached !== undefined && Date.now() - cached.at < LIST_CACHE_MS) ids = cached.ids
      else if (ids.length === 0) continue
      for (const modelId of ids) {
        rows.push({
          provider,
          id: localModelId(endpoint.id, modelId),
          name: modelId,
          description: `${endpoint.name} · ${endpoint.baseURL}`,
          inputModalities: ['text'],
        })
      }
    }
    return rows
  }

  /** Refresh the cached model list for one endpoint (called by the UI probe). */
  async rememberModels(endpoint) {
    const models = await listModels(endpoint.baseURL, endpoint.apiKey)
    this.cache.set(endpoint.id, { at: Date.now(), ids: models.map(model => model.id) })
    return models
  }

  async resolveModel(provider, model) {
    const id = String(model ?? '')
    if (provider === ROUTE_ENGINE) {
      const entry = this.deps.engine.model(id)
      return {
        provider,
        id,
        name: entry?.name ?? id,
        context: { contextWindow: entry?.contextWindow ?? 4096 },
        defaultMaxTokens: entry?.defaultMaxTokens ?? 1024,
        inputModalities: ['text'],
      }
    }
    if (provider === ROUTE_APP) {
      const entry = this.deps.appBridge.listModels().find(candidate => candidate.id === id)
      return {
        provider,
        id,
        name: entry?.name ?? id,
        context: { contextWindow: 8192 },
        defaultMaxTokens: 2048,
        inputModalities: ['text'],
      }
    }
    const { endpointId, modelId } = splitLocalModelId(id)
    const endpoint = this.deps.store().endpoints.find(candidate => candidate.id === endpointId)
    return {
      provider,
      id,
      name: modelId || id,
      context: { contextWindow: endpoint?.contextWindow ?? 8192 },
      defaultMaxTokens: 2048,
      inputModalities: ['text'],
    }
  }

  async prepareCall(provider, model) {
    return {
      model: await this.resolveModel(provider, model),
      stream: options => this.stream(options),
    }
  }

  /**
   * Stream one completion.
   *
   * @param {object} options harness GenerateOptions
   * @returns {AsyncIterable<object>} harness StreamChunks
   */
  stream(options) {
    const provider = String(options?.provider ?? ROUTE_LOCAL)
    const self = this
    return (async function* run() {
      const writer = new ChunkWriter()
      let usage
      try {
        const events = self.route(provider, options)
        for await (const event of events) {
          if (event.t === 'text') {
            for (const chunk of writer.text(event.text)) yield chunk
          } else if (event.t === 'reasoning') {
            for (const chunk of writer.reasoning(event.text)) yield chunk
          } else if (event.t === 'tool') {
            for (const chunk of writer.tool(event.index, event.id, event.name, event.argsDelta)) yield chunk
          } else if (event.t === 'usage') {
            usage = { inputTokens: event.inputTokens, outputTokens: event.outputTokens }
          } else if (event.t === 'finish') {
            for (const chunk of writer.close()) yield chunk
            if (usage !== undefined) yield { type: 'usage', usage }
            if (event.reason?.kind === 'aborted') {
              yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'request aborted', code: 'ABORTED' } } }
            } else if (event.reason?.kind === 'error') {
              yield { type: 'finish', reason: event.reason }
            } else {
              yield { type: 'finish', reason: { kind: event.reason?.kind === 'max-tokens' ? 'max-tokens' : event.reason?.kind === 'tool-calls' ? 'tool-calls' : 'stop' } }
            }
          }
        }
      } catch (error) {
        for (const chunk of writer.close()) yield chunk
        if (usage !== undefined) yield { type: 'usage', usage }
        const code = error instanceof UpstreamError ? error.code : 'SERVER'
        yield {
          type: 'finish',
          reason: {
            kind: options?.signal?.aborted === true ? 'aborted' : 'error',
            failure: { message: String(error?.message ?? error), code },
          },
        }
      }
    })()
  }

  /** Pick the backend that owns this route. */
  route(provider, options) {
    if (provider === ROUTE_ENGINE) return this.deps.engine.stream(options)
    if (provider === ROUTE_APP) return this.deps.appBridge.stream(options)
    const { endpointId, modelId } = splitLocalModelId(options?.model)
    const endpoint = this.deps.store().endpoints.find(candidate => candidate.id === endpointId)
    if (endpoint === undefined) {
      return (async function* missing() {
        yield { t: 'finish', reason: { kind: 'error', failure: { message: `本地端点 ${endpointId} 不存在或已被删除`, code: 'CONFIG_DISABLED' } } }
      })()
    }
    return streamChat({
      baseURL: endpoint.baseURL,
      apiKey: endpoint.apiKey,
      model: modelId,
      messages: options?.messages ?? [],
      system: typeof options?.system === 'string' ? options.system : undefined,
      tools: options?.tools,
      temperature: options?.temperature,
      maxTokens: options?.maxTokens,
      signal: options?.signal,
    })
  }
}
