/**
 * The plugin's own settings document.
 *
 * Deliberately a JSON file rather than the Loader row's `config`: these values
 * change while the plugin runs (an endpoint is added, an engine is started), and
 * a Loader config edit would restart the plugin and drop every live engine.
 *
 * @module dsh-local-models/src/store
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { configPath } from './paths.js'

const DEFAULTS = {
  /** OpenAI-compatible servers the user connected. */
  endpoints: [],
  /** Bundled llama.cpp engine settings. */
  engine: {
    port: 8099,
    threads: 0,
    contextSize: 4096,
    /** Extra llama-server flags, one string each. */
    extraArgs: [],
  },
  /** Phone-app bridge (MNN Chat / Edge Gallery driven through the phone tools). */
  app: {
    enabled: false,
    target: 'mnn',
    timeoutMs: 180000,
  },
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function normalize(raw) {
  const merged = { ...clone(DEFAULTS), ...(raw && typeof raw === 'object' ? raw : {}) }
  if (!Array.isArray(merged.endpoints)) merged.endpoints = []
  merged.endpoints = merged.endpoints
    .filter(entry => entry && typeof entry === 'object' && typeof entry.baseURL === 'string')
    .map(entry => ({
      id: String(entry.id ?? crypto.randomUUID()),
      name: String(entry.name ?? entry.baseURL),
      baseURL: String(entry.baseURL).replace(/\/+$/, ''),
      apiKey: typeof entry.apiKey === 'string' ? entry.apiKey : '',
      contextWindow: Number.isFinite(entry.contextWindow) ? entry.contextWindow : 8192,
      enabled: entry.enabled !== false,
      /** Filled by the last successful probe. */
      models: Array.isArray(entry.models) ? entry.models.map(String) : [],
      lastProbeAt: typeof entry.lastProbeAt === 'string' ? entry.lastProbeAt : '',
      source: typeof entry.source === 'string' ? entry.source : 'manual',
    }))
  merged.engine = { ...clone(DEFAULTS.engine), ...(raw?.engine ?? {}) }
  merged.app = { ...clone(DEFAULTS.app), ...(raw?.app ?? {}) }
  return merged
}

export class Store {
  constructor() {
    this.state = normalize(undefined)
    this.loaded = false
  }

  load() {
    const file = configPath()
    try {
      const text = fs.readFileSync(file, 'utf8')
      this.state = normalize(JSON.parse(text))
    } catch {
      this.state = normalize(undefined)
    }
    this.loaded = true
    return this.state
  }

  /** Read the current document, loading it on first use. */
  get() {
    if (!this.loaded) this.load()
    return this.state
  }

  /** Whole-document replace with an atomic write. */
  save(next) {
    this.state = normalize(next)
    this.loaded = true
    const file = configPath()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`, 'utf8')
    fs.renameSync(tmp, file)
    return this.state
  }

  /** A shallow, function-returning update helper. */
  update(mutate) {
    const draft = clone(this.get())
    mutate(draft)
    return this.save(draft)
  }
}

export const store = new Store()
