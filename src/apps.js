/**
 * Phone-app bridge (experimental).
 *
 * MNN Chat and AI Edge Gallery keep their weights in app-private storage and
 * publish no HTTP API, so the only way to use *the app itself* as a backend is
 * to drive its UI: open it, type the prompt, wait for the answer, read it back.
 *
 * That is exactly what the harness phone tools do (`mcp__phone__open`,
 * `mcp__phone__type`, `mcp__phone__screen`). This module reaches them through
 * whatever tool registry the host exposes and degrades to a precise error when
 * it cannot: a silent hang inside a model call is worse than a clear refusal.
 *
 * @module dsh-local-models/src/apps
 */

const APPS = [
  { id: 'mnn-chat', name: 'MNN Chat', app: 'MNN Chat', description: '阿里 MNN 本地聊天（屏幕驱动，较慢）' },
  { id: 'edge-gallery', name: 'Edge Gallery', app: 'Edge Gallery', description: 'Google AI Edge Gallery（屏幕驱动，较慢）' },
]

const TOOL_SCREEN = 'mcp__phone__screen'
const TOOL_OPEN = 'mcp__phone__open'
const TOOL_TYPE = 'mcp__phone__type'
const TOOL_KEY = 'mcp__phone__key'

function screenText(value) {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return ''
  if (typeof value === 'object') {
    for (const key of ['text', 'content', 'screen', 'output', 'result']) {
      const inner = value[key]
      if (typeof inner === 'string' && inner !== '') return inner
    }
    try {
      return JSON.stringify(value)
    } catch {
      return ''
    }
  }
  return String(value)
}

export class AppBridge {
  /**
   * @param {() => object} store read settings
   * @param {(provider: string) => object|undefined} toolRegistry resolves `ctx.get('tools')`
   */
  constructor(store, toolRegistry) {
    this.store = store
    this.toolRegistry = toolRegistry
  }

  get available() {
    const tools = this.toolRegistry()
    return tools !== undefined && typeof tools.get === 'function' && tools.get(TOOL_SCREEN) !== undefined
  }

  get config() {
    return this.store().app ?? {}
  }

  listModels() {
    if (this.available !== true || this.config.enabled !== true) return []
    return APPS.map(app => ({
      id: app.id,
      name: app.name,
      description: app.description,
      inputModalities: ['text'],
      contextWindow: 8192,
      defaultMaxTokens: 2048,
    }))
  }

  /** Call one phone tool, tolerating both the registry and the definition shape. */
  async call(name, args) {
    const tools = this.toolRegistry()
    if (tools === undefined) throw new Error('宿主没有提供工具注册表')
    const definition = tools.get(name)
    if (definition === undefined) throw new Error(`宿主没有 ${name}（手机工具没接进来）`)
    const callId = `local-models-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
    if (typeof tools.execute === 'function') {
      try {
        const result = await tools.execute({
          calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args ?? {}) }],
          signal: AbortSignal.timeout(60000),
        })
        const outcomes = result?.results ?? result?.outcomes ?? result
        const first = Array.isArray(outcomes) ? outcomes[0] : undefined
        const value = first?.value ?? first?.output ?? first?.result ?? first
        return screenText(value)
      } catch (error) {
        throw new Error(`调用 ${name} 失败：${String(error?.message ?? error)}`)
      }
    }
    throw new Error('工具注册表不支持执行（这个宿主没有暴露 tools.execute）')
  }

  /**
   * One full app turn: open, type, wait for a stable screen, return the answer.
   *
   * @param {object} options harness GenerateOptions
   */
  async *stream(options) {
    const modelId = String(options?.model ?? '')
    const app = APPS.find(candidate => candidate.id === modelId)
    if (app === undefined) {
      yield { t: 'finish', reason: { kind: 'error', failure: { message: `未知 App：${modelId}`, code: 'MODEL_NOT_FOUND' } } }
      return
    }
    if (this.available !== true) {
      yield {
        t: 'finish',
        reason: {
          kind: 'error',
          failure: { message: '手机工具没有接进来：这个宿主没暴露 mcp__phone__* 工具，屏幕驱动不可用。改用本地服务接入。', code: 'CONFIG_DISABLED' },
        },
      }
      return
    }
    const prompt = lastUserText(options?.messages)
    if (prompt === '') {
      yield { t: 'finish', reason: { kind: 'error', failure: { message: '没有用户消息可发送', code: 'SERVER' } } }
      return
    }
    try {
      yield* this.runTurn(app, prompt, options?.signal)
    } catch (error) {
      yield { t: 'finish', reason: { kind: 'error', failure: { message: String(error?.message ?? error), code: 'SERVER' } } }
    }
  }

  async *runTurn(app, prompt, signal) {
    await this.call(TOOL_OPEN, { app: app.app })
    await new Promise(resolve => setTimeout(resolve, 2500))
    await this.call(TOOL_TYPE, { text: prompt, submit: true })
    const deadline = Date.now() + (Number(this.config.timeoutMs) || 180000)
    let previous = ''
    let stable = 0
    let answer = ''
    while (Date.now() < deadline) {
      if (signal?.aborted === true) {
        yield { t: 'finish', reason: { kind: 'aborted' } }
        return
      }
      await new Promise(resolve => setTimeout(resolve, 2500))
      const current = await this.call(TOOL_SCREEN, {})
      if (current !== '' && current === previous) stable += 1
      else stable = 0
      previous = current
      if (stable >= 2 && current.length > prompt.length) {
        answer = current
        break
      }
    }
    if (answer === '') {
      yield { t: 'finish', reason: { kind: 'error', failure: { message: '等待 App 回话超时，没有读到稳定的回复', code: 'TIMEOUT' } } }
      return
    }
    const reply = answer.split('\n').filter(line => line.trim() !== '' && !line.includes(prompt.slice(0, 20))).join('\n')
    const text = reply.trim() === '' ? answer : reply
    yield { t: 'text', text }
    yield { t: 'finish', reason: { kind: 'stop' } }
  }
}

function lastUserText(messages) {
  for (let index = (messages?.length ?? 0) - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'user') continue
    const blocks = Array.isArray(message.content) ? message.content : []
    const text = blocks.filter(block => block?.type === 'text').map(block => block.text).join('\n')
    if (text.trim() !== '') return text.trim()
  }
  return ''
}
