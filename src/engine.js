/**
 * The bundled inference engine.
 *
 * "Import a model zip and run it" only becomes real if something can execute
 * the weights. This module owns that something: it downloads a llama.cpp
 * `llama-server` build for this machine's architecture into its own directory,
 * extracts it, and runs exactly one server for the selected GGUF at a time.
 *
 * The server is an ordinary OpenAI-compatible endpoint once it is up, so the
 * adapter reaches it through the same client as every other local server — the
 * engine route adds process management, nothing else.
 *
 * @module dsh-local-models/src/engine
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { engineDir, engineLogPath, modelsDir } from './paths.js'
import { listModels, streamChat } from './openai.js'

const RELEASE_API = 'https://api.github.com/repos/ggml-org/llama.cpp/releases'
const HEALTH_TIMEOUT_MS = 90000

function archAssetSuffix() {
  if (process.arch === 'arm64') return 'ubuntu-arm64'
  if (process.arch === 'x64') return 'ubuntu-x64'
  return undefined
}

function executableAt(dir) {
  const candidates = []
  const walk = (current, depth) => {
    if (depth > 3) return
    let entries = []
    try {
      entries = fs.readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full, depth + 1)
      else if (entry.name === 'llama-server') candidates.push(full)
    }
  }
  walk(dir, 0)
  return candidates[0]
}

function humanSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return ''
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)}${units[unit]}`
}

/** Every GGUF this plugin knows about, newest first. */
export function scanModels() {
  const root = modelsDir()
  const out = []
  const walk = (current, depth) => {
    if (depth > 4) return
    let entries = []
    try {
      entries = fs.readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        walk(full, depth + 1)
        continue
      }
      const lower = entry.name.toLowerCase()
      if (!lower.endsWith('.gguf')) continue
      let stat
      try {
        stat = fs.statSync(full)
      } catch {
        continue
      }
      out.push({
        id: path.relative(root, full),
        path: full,
        name: entry.name.replace(/\.gguf$/i, ''),
        sizeBytes: stat.size,
        size: humanSize(stat.size),
        modifiedAt: stat.mtime.toISOString(),
      })
    }
  }
  walk(root, 0)
  out.sort((a, b) => (a.modifiedAt < b.modifiedAt ? 1 : -1))
  return out
}


/**
 * Run one installed binary once and fail loudly when the machine lacks a shared
 * library it needs. Silent `ENOENT`-style link errors otherwise surface 90
 * seconds later as "the engine never became ready", which reads as a timeout
 * rather than a missing package.
 */
function probeBinary(binary) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    const collect = chunk => { output += String(chunk) }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    child.on('error', error => reject(new Error(`无法启动 ${binary}：${error.message}`)))
    child.on('exit', code => {
      if (code === 0) {
        resolve()
        return
      }
      const text = output.trim()
      const missing = /error while loading shared libraries: ([^\s:]+)/.exec(text)?.[1]
      if (missing !== undefined) {
        reject(new Error(`引擎缺少运行库 ${missing}：先执行 apt-get install -y libgomp1（裸机或精简系统常见）再试。`))
        return
      }
      reject(new Error(`引擎自检失败（${code}）：${text.slice(0, 300)}`))
    })
  })
}

export class Engine {
  constructor(store) {
    this.store = store
    this.child = null
    this.current = undefined
    this.baseURL = undefined
    this.logs = []
    this.starting = undefined
    /** Mutable runtime status for the settings page. */
    this.status = { state: 'idle', model: undefined, baseURL: undefined, pid: undefined, detail: '' }
  }

  configure() {
    return this.store().engine ?? {}
  }

  listModels() {
    return scanModels().map(model => ({
      id: model.id,
      name: model.name,
      description: `${model.size} · ${model.id}`,
      contextWindow: Number(this.configure().contextSize) || 4096,
      defaultMaxTokens: 1024,
      ...model,
    }))
  }

  model(id) {
    return this.listModels().find(entry => entry.id === id)
  }

  binary() {
    const configured = typeof this.configure().binary === 'string' ? this.configure().binary.trim() : ''
    if (configured !== '' && fs.existsSync(configured)) return configured
    return executableAt(engineDir())
  }

  /** Human-readable runtime state for the settings page. */
  view() {
    const binary = this.binary()
    return {
      ...this.status,
      binary: binary ?? '',
      installed: binary !== undefined,
      models: this.listModels(),
      logs: this.logs.slice(-40),
    }
  }

  record(line) {
    const text = String(line).replace(/\s+$/, '')
    if (text === '') return
    this.logs.push(text.slice(0, 400))
    if (this.logs.length > 400) this.logs.splice(0, this.logs.length - 400)
  }

  /**
   * Download and unpack a llama.cpp build for this machine.
   *
   * @param {(message: string) => void} [onProgress]
   */
  async installRuntime(onProgress) {
    const suffix = archAssetSuffix()
    if (suffix === undefined) throw new Error(`没有匹配 ${process.arch} 的预编译引擎`)
    const info = await fetch(`${RELEASE_API}?per_page=3`, { headers: { accept: 'application/vnd.github+json' } })
      .then(response => response.json())
      .catch(() => undefined)
    if (!Array.isArray(info)) throw new Error('无法从 GitHub 读取 llama.cpp 发布信息（可能是网络受限）')
    let asset
    for (const release of info) {
      asset = (release.assets ?? []).find(candidate => String(candidate.name).includes(suffix) && String(candidate.name).endsWith('.tar.gz'))
      if (asset !== undefined) break
    }
    if (asset === undefined) throw new Error(`没有找到 ${suffix} 的 llama.cpp 预编译包`)

    onProgress?.(`下载 ${asset.name}（${humanSize(asset.size)}）`)
    const archive = path.join(engineDir(), asset.name)
    const part = `${archive}.part`
    const target = path.join(engineDir(), `llama-${asset.name.replace(/\.tar\.gz$/, '')}`)
    if (!fs.existsSync(archive) || fs.statSync(archive).size !== asset.size) {
      let start = 0
      try {
        start = fs.statSync(part).size
      } catch {
        start = 0
      }
      if (start > asset.size) {
        fs.rmSync(part, { force: true })
        start = 0
      }
      const headers = start > 0 ? { range: `bytes=${start}-` } : {}
      const response = await fetch(asset.browser_download_url, { headers })
      if (!response.ok || response.body === null) {
        throw new Error(`下载失败：HTTP ${response.status}`)
      }
      if (start > 0 && response.status !== 206) {
        // The server ignored the range: start over rather than corrupt the file.
        start = 0
        fs.rmSync(part, { force: true })
      }
      const sink = fs.createWriteStream(part, { flags: start > 0 ? 'a' : 'w' })
      let received = start
      let lastReport = Date.now()
      try {
        for await (const chunk of response.body) {
          received += chunk.byteLength
          if (!sink.write(Buffer.from(chunk))) {
            await new Promise(resolve => sink.once('drain', resolve))
          }
          if (Date.now() - lastReport > 5000) {
            lastReport = Date.now()
            onProgress?.(`已下载 ${humanSize(received)} / ${humanSize(asset.size)}`)
          }
        }
      } catch (error) {
        sink.destroy()
        throw new Error(`下载中断（已保留 ${humanSize(received)}，下次继续）：${String(error?.message ?? error)}`)
      }
      await new Promise((resolve, reject) => sink.end(resolve))
      const size = fs.existsSync(part) ? fs.statSync(part).size : 0
      if (asset.size > 0 && size !== asset.size) {
        throw new Error(`下载不完整：${size} / ${asset.size}（保留的 .part 会在下次继续）`)
      }
      fs.renameSync(part, archive)
    }
    onProgress?.('解包中')

    fs.mkdirSync(target, { recursive: true })
    await new Promise((resolve, reject) => {
      const tar = spawn('tar', ['-xzf', archive, '-C', target], { stdio: ['ignore', 'pipe', 'pipe'] })
      let stderr = ''
      tar.stderr.on('data', chunk => { stderr += String(chunk) })
      tar.on('error', error => reject(new Error(`无法启动 tar：${error.message}`)))
      tar.on('exit', code => (code === 0 ? resolve() : reject(new Error(`解包失败：${stderr.slice(0, 300)}`))))
    })
    for (const name of fs.readdirSync(target)) {
      const full = path.join(target, name)
      if (name.startsWith('llama-') || name === 'llama-server') {
        try {
          fs.chmodSync(full, 0o755)
        } catch {
          // a read-only mount keeps the mode bits; the caller sees the failure
        }
      }
    }
    const binary = executableAt(engineDir())
    if (binary === undefined) throw new Error('解包完成但没有找到 llama-server')
    try {
      fs.chmodSync(binary, 0o755)
    } catch {
      /* see above */
    }
    await probeBinary(binary)
    onProgress?.(`引擎已就绪：${binary}`)
    return binary
  }

  /** Start (or reuse) the server for one model. */
  async ensureRunning(modelId) {
    if (this.status.state === 'running' && this.current === modelId && this.baseURL !== undefined) {
      return this.baseURL
    }
    if (this.starting !== undefined) await this.starting
    if (this.status.state === 'running' && this.current === modelId && this.baseURL !== undefined) {
      return this.baseURL
    }
    this.starting = this.start(modelId)
    try {
      return await this.starting
    } finally {
      this.starting = undefined
    }
  }

  async start(modelId) {
    const entry = this.model(modelId)
    if (entry === undefined) throw new Error(`模型 ${modelId} 不在 ${modelsDir()} 里`)
    const binary = this.binary()
    if (binary === undefined) throw new Error('还没有下载推理引擎：先在设置页点“安装引擎”，或配置 engine.binary')
    await this.stop()

    const config = this.configure()
    const port = Number(config.port) > 0 ? Number(config.port) : 8099
    const threads = Number(config.threads) > 0 ? Number(config.threads) : Math.max(1, Math.min(6, os.cpus().length - 1))
    const contextSize = Number(config.contextSize) > 0 ? Number(config.contextSize) : 4096
    const extra = Array.isArray(config.extraArgs) ? config.extraArgs.map(String) : []
    const args = [
      '-m', entry.path,
      '--host', '127.0.0.1',
      '--port', String(port),
      '-c', String(contextSize),
      '-t', String(threads),
      '--no-webui',
      ...extra,
    ]
    this.record(`$ ${binary} ${args.join(' ')}`)
    const log = fs.createWriteStream(engineLogPath(), { flags: 'a' })
    const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    this.child = child
    this.current = modelId
    this.baseURL = `http://127.0.0.1:${port}/v1`
    this.status = { state: 'starting', model: modelId, baseURL: this.baseURL, pid: child.pid, detail: '' }
    const onData = chunk => {
      const text = String(chunk)
      log.write(text)
      for (const line of text.split('\n')) this.record(line)
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.on('exit', code => {
      this.record(`llama-server exited with ${code}`)
      if (this.child === child) {
        this.child = null
        this.status = { state: 'idle', model: undefined, baseURL: undefined, pid: undefined, detail: `exit ${code}` }
      }
    })

    const deadline = Date.now() + HEALTH_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (this.child === null) throw new Error(`引擎启动失败：${this.status.detail || '进程退出'}`)
      try {
        await listModels(this.baseURL, '', AbortSignal.timeout(4000))
        this.status = { state: 'running', model: modelId, baseURL: this.baseURL, pid: child.pid, detail: '' }
        this.record(`engine ready at ${this.baseURL}`)
        return this.baseURL
      } catch {
        await new Promise(resolve => setTimeout(resolve, 1200))
      }
    }
    throw new Error('引擎在 90 秒内没有就绪，查看设置页里的运行日志')
  }

  async stop() {
    const child = this.child
    this.child = null
    this.current = undefined
    this.baseURL = undefined
    this.status = { state: 'idle', model: undefined, baseURL: undefined, pid: undefined, detail: '' }
    if (child === null) return
    try {
      child.kill('SIGTERM')
    } catch {
      /* already gone */
    }
    await new Promise(resolve => setTimeout(resolve, 400))
    try {
      child.kill('SIGKILL')
    } catch {
      /* already gone */
    }
  }

  /** The adapter's stream for one engine-hosted model. */
  stream(options) {
    const self = this
    const modelId = String(options?.model ?? '')
    return (async function* run() {
      let baseURL
      try {
        baseURL = await self.ensureRunning(modelId)
      } catch (error) {
        yield { t: 'finish', reason: { kind: 'error', failure: { message: String(error?.message ?? error), code: 'SERVER' } } }
        return
      }
      yield* streamChat({
        baseURL,
        model: modelId,
        messages: options?.messages ?? [],
        system: typeof options?.system === 'string' ? options.system : undefined,
        tools: options?.tools,
        temperature: options?.temperature,
        maxTokens: options?.maxTokens,
        signal: options?.signal,
        timeoutMs: 300000,
      })
    })()
  }
}
