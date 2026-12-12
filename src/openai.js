/**
 * A small OpenAI-compatible client.
 *
 * It speaks the two endpoints every local runtime agrees on — `GET /models` and
 * `POST /chat/completions` with `stream: true` — and yields normalized events so
 * that the adapter layer never parses SSE and the engine layer never knows how
 * the model is hosted.
 *
 * @module dsh-local-models/src/openai
 */
import { toChatMessages, toToolDefs } from './messages.js'

export class UpstreamError extends Error {
  /**
   * @param {string} message
   * @param {{code?: string, status?: number}} [options]
   */
  constructor(message, options = {}) {
    super(message)
    this.name = 'UpstreamError'
    this.code = options.code ?? 'SERVER'
    this.status = options.status
  }
}

function headersFor(apiKey) {
  const headers = { 'content-type': 'application/json', accept: 'text/event-stream' }
  if (typeof apiKey === 'string' && apiKey.trim() !== '') {
    headers.authorization = `Bearer ${apiKey.trim()}`
  }
  return headers
}

function joinURL(baseURL, path) {
  return `${String(baseURL).replace(/\/+$/, '')}${path}`
}

function timeoutSignal(outer, ms) {
  const timeout = AbortSignal.timeout(ms)
  if (outer === undefined) return timeout
  // `AbortSignal.any` keeps both the caller's cancellation and our deadline.
  return AbortSignal.any([outer, timeout])
}

/**
 * List the models a server advertises.
 *
 * Shaped to survive the differences local runtimes actually ship: `data[].id`
 * (llama.cpp, Ollama's OpenAI shim, vLLM), a bare array, or Ollama's native
 * `/api/tags` answer.
 *
 * @returns {Promise<Array<{id: string, contextWindow?: number}>>}
 */
export async function listModels(baseURL, apiKey, signal) {
  let response
  try {
    response = await fetch(joinURL(baseURL, '/models'), {
      headers: headersFor(apiKey),
      signal: timeoutSignal(signal, 15000),
    })
  } catch (error) {
    throw new UpstreamError(`cannot reach ${baseURL}: ${error.message}`, { code: 'TRANSPORT' })
  }
  if (!response.ok) {
    throw new UpstreamError(`${baseURL}/models answered ${response.status}`, {
      status: response.status,
      code: response.status === 401 || response.status === 403 ? 'AUTH' : 'SERVER',
    })
  }
  const body = await response.json().catch(() => undefined)
  const rows = Array.isArray(body)
    ? body
    : Array.isArray(body?.data)
      ? body.data
      : Array.isArray(body?.models)
        ? body.models
        : []
  const out = []
  for (const row of rows) {
    const id = String(row?.id ?? row?.name ?? row?.model ?? '').trim()
    if (id === '') continue
    const contextWindow = Number(row?.context_window ?? row?.contextWindow ?? row?.details?.context_length ?? 0)
    out.push(Number.isFinite(contextWindow) && contextWindow > 0 ? { id, contextWindow } : { id })
  }
  return out
}

/**
 * Stream one chat completion, normalized.
 *
 * @param {object} request
 * @param {string} request.baseURL
 * @param {string} [request.apiKey]
 * @param {string} request.model
 * @param {Array<object>} request.messages harness messages
 * @param {string} [request.system]
 * @param {Array<object>} [request.tools]
 * @param {number} [request.temperature]
 * @param {number} [request.maxTokens]
 * @param {AbortSignal} [request.signal]
 * @param {number} [request.timeoutMs]
 * @yields normalized events
 */
export async function* streamChat(request) {
  const body = {
    model: request.model,
    messages: toChatMessages(request.messages, request.system),
    stream: true,
    stream_options: { include_usage: true },
  }
  const tools = toToolDefs(request.tools)
  if (tools.length > 0) body.tools = tools
  if (Number.isFinite(request.temperature)) body.temperature = request.temperature
  if (Number.isFinite(request.maxTokens) && request.maxTokens > 0) body.max_tokens = request.maxTokens

  let response
  try {
    response = await fetch(joinURL(request.baseURL, '/chat/completions'), {
      method: 'POST',
      headers: headersFor(request.apiKey),
      body: JSON.stringify(body),
      signal: timeoutSignal(request.signal, request.timeoutMs ?? 180000),
    })
  } catch (error) {
    if (request.signal?.aborted === true) {
      yield { t: 'finish', reason: { kind: 'aborted' } }
      return
    }
    throw new UpstreamError(`cannot reach ${request.baseURL}: ${error.message}`, { code: 'TRANSPORT' })
  }

  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new UpstreamError(
      `${request.baseURL} answered ${response.status}${text === '' ? '' : `: ${text.slice(0, 400)}`}`,
      { status: response.status, code: response.status === 401 || response.status === 403 ? 'AUTH' : 'SERVER' },
    )
  }
  if (response.body === null) {
    // A server that ignores `stream: true` still answers JSON; take one shot.
    const json = await response.json().catch(() => undefined)
    const message = json?.choices?.[0]?.message
    if (typeof message?.content === 'string' && message.content !== '') {
      yield { t: 'text', text: message.content }
    }
    for (const call of message?.tool_calls ?? []) {
      yield { t: 'tool', index: 0, id: String(call.id ?? ''), name: String(call.function?.name ?? ''), argsDelta: String(call.function?.arguments ?? '') }
    }
    yield { t: 'usage', inputTokens: json?.usage?.prompt_tokens ?? 0, outputTokens: json?.usage?.completion_tokens ?? 0 }
    yield { t: 'finish', reason: { kind: 'stop' } }
    return
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let sawContent = false
  const toolIndexBySlot = new Map()

  const handle = (payload) => {
    const choice = payload?.choices?.[0]
    const delta = choice?.delta ?? {}
    const events = []
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content !== '') {
      events.push({ t: 'reasoning', text: delta.reasoning_content })
    }
    if (typeof delta.content === 'string' && delta.content !== '') {
      sawContent = true
      events.push({ t: 'text', text: delta.content })
    }
    for (const call of delta.tool_calls ?? []) {
      const slot = Number.isInteger(call.index) ? call.index : 0
      if (!toolIndexBySlot.has(slot)) toolIndexBySlot.set(slot, toolIndexBySlot.size)
      events.push({
        t: 'tool',
        index: toolIndexBySlot.get(slot),
        id: typeof call.id === 'string' ? call.id : undefined,
        name: typeof call.function?.name === 'string' ? call.function.name : undefined,
        argsDelta: typeof call.function?.arguments === 'string' ? call.function.arguments : '',
      })
    }
    if (payload?.usage) {
      events.push({
        t: 'usage',
        inputTokens: Number(payload.usage.prompt_tokens ?? 0),
        outputTokens: Number(payload.usage.completion_tokens ?? 0),
      })
    }
    if (typeof choice?.finish_reason === 'string') {
      events.push({ t: 'finish-reason', value: choice.finish_reason })
    }
    return events
  }

  let finishReason
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let cut = buffer.indexOf('\n')
    while (cut !== -1) {
      const line = buffer.slice(0, cut).trim()
      buffer = buffer.slice(cut + 1)
      if (line.startsWith('data:')) {
        const data = line.slice(5).trim()
        if (data !== '' && data !== '[DONE]') {
          let payload
          try {
            payload = JSON.parse(data)
          } catch {
            payload = undefined
          }
          if (payload !== undefined) {
            for (const event of handle(payload)) {
              if (event.t === 'finish-reason') finishReason = event.value
              else yield event
            }
          }
        }
      }
      cut = buffer.indexOf('\n')
    }
  }

  if (request.signal?.aborted === true) {
    yield { t: 'finish', reason: { kind: 'aborted' } }
    return
  }
  if (finishReason === undefined && sawContent === false) {
    throw new UpstreamError('the server closed the stream without any content', { code: 'EMPTY_RESPONSE' })
  }
  yield {
    t: 'finish',
    reason: {
      kind: finishReason === 'length' ? 'max-tokens' : finishReason === 'tool_calls' ? 'tool-calls' : 'stop',
    },
  }
}
