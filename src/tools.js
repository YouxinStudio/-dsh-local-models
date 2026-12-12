/**
 * Agent-facing tools.
 *
 * The settings page is for the human; these are for the model. Both drive the
 * same store, engine, and adapter, so a model can wire up a local server that
 * the user then sees in the picker.
 *
 * @module dsh-local-models/src/tools
 */
import crypto from 'node:crypto'

import { importZip } from './zip.js'
import { listModels } from './openai.js'

const STATE_OUTPUT = {
  type: 'object',
  additionalProperties: true,
  properties: {
    endpoints: {
      type: 'array',
      description: 'Connected OpenAI-compatible servers.',
      items: {
        type: 'object',
        additionalProperties: true,
        properties: {
          id: { type: 'string', description: 'Endpoint id.' },
          name: { type: 'string', description: 'Display name.' },
          baseURL: { type: 'string', description: 'Base URL.' },
          models: { type: 'array', items: { type: 'string' }, description: 'Model ids.' },
        },
        required: ['id', 'name', 'baseURL', 'models'],
      },
    },
    engine: {
      type: 'object',
      additionalProperties: true,
      description: 'Bundled llama.cpp engine state.',
      properties: {
        state: { type: 'string', description: 'idle | starting | running' },
        installed: { type: 'boolean', description: 'Whether llama-server exists.' },
        model: { type: 'string', description: 'Model currently served, if any.' },
      },
      required: ['state', 'installed'],
    },
    models: {
      type: 'array',
      description: 'Imported model files.',
      items: {
        type: 'object',
        additionalProperties: true,
        properties: {
          id: { type: 'string', description: 'Model id passed to local_models_run.' },
          name: { type: 'string', description: 'File name.' },
          size: { type: 'string', description: 'Human readable size.' },
        },
        required: ['id', 'name', 'size'],
      },
    },
  },
  required: ['endpoints', 'engine', 'models'],
}

function textRender(value) {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

/**
 * @param {object} ctx cordis context (already has `tools`)
 * @param {object} deps shared services
 */
export function registerTools(ctx, deps) {
  const { store, engine, adapter } = deps
  const disposers = []
  const reg = definition => {
    const dispose = ctx.tools.register(definition)
    if (typeof dispose === 'function') disposers.push(dispose)
  }

  const view = () => {
    const document = store.get()
    return {
      endpoints: document.endpoints.map(endpoint => ({
        id: endpoint.id,
        name: endpoint.name,
        baseURL: endpoint.baseURL,
        models: endpoint.models,
      })),
      engine: { state: engine.status.state, installed: engine.binary() !== undefined, model: engine.status.model ?? '' },
      models: engine.listModels().map(model => ({ id: model.id, name: model.name, size: model.size })),
    }
  }

  reg({
    name: 'local_models_state',
    description: '列出本地模型插件当前连接的 OpenAI 兼容服务、内置引擎状态，以及已导入的模型文件。',
    parameters: {},
    output: { schema: STATE_OUTPUT, render: textRender },
    async execute() {
      return view()
    },
  })

  reg({
    name: 'local_models_connect',
    description: '接入一个本地或局域网的 OpenAI 兼容服务（MNN Chat 的 mnncli serve、llama.cpp、Ollama、LM Studio 等）：探测 /v1/models 并保存，之后这些模型会出现在模型选择器的「本地服务」分组里。',
    parameters: {
      baseURL: { type: 'string', required: true, description: '以 /v1 结尾的服务地址，例如 http://127.0.0.1:8099/v1' },
      name: { type: 'string', description: '显示名，默认用地址' },
      apiKey: { type: 'string', description: '可选 API Key' },
      contextWindow: { type: 'integer', description: '上下文长度，默认 8192' },
    },
    output: { schema: STATE_OUTPUT, render: textRender },
    async execute(args) {
      const baseURL = String(args?.baseURL ?? '').trim().replace(/\/+$/, '')
      if (baseURL === '') throw new Error('需要 baseURL')
      const models = await listModels(baseURL, args?.apiKey)
      const id = crypto.randomUUID()
      await adapter.rememberModels({ id, baseURL, apiKey: args?.apiKey ?? '' }).catch(() => undefined)
      store.update(draft => {
        const existing = draft.endpoints.find(entry => entry.baseURL === baseURL)
        const row = {
          id: existing?.id ?? id,
          name: String(args?.name ?? existing?.name ?? baseURL),
          baseURL,
          apiKey: typeof args?.apiKey === 'string' ? args.apiKey : (existing?.apiKey ?? ''),
          contextWindow: Number(args?.contextWindow) > 0 ? Number(args.contextWindow) : (existing?.contextWindow ?? 8192),
          enabled: true,
          models: models.map(model => model.id),
          lastProbeAt: new Date().toISOString(),
          source: 'tool',
        }
        if (existing === undefined) draft.endpoints.push(row)
        else Object.assign(existing, row)
      })
      return view()
    },
  })

  reg({
    name: 'local_models_disconnect',
    description: '断开并删除一个已接入的本地服务。',
    parameters: {
      id: { type: 'string', required: true, description: 'local_models_state 返回的端点 id' },
    },
    output: { schema: STATE_OUTPUT, render: textRender },
    async execute(args) {
      store.update(draft => {
        draft.endpoints = draft.endpoints.filter(entry => entry.id !== args?.id)
      })
      return view()
    },
  })

  reg({
    name: 'local_models_import',
    description: '导入一个本地模型 zip（解压到插件自己的模型目录），并报告里面有没有可被内置引擎运行的 .gguf。',
    parameters: {
      zipPath: { type: 'string', required: true, description: 'zip 的绝对路径，例如 /sdcard/Download/Qwen3-0.6B-Q4.zip' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          dir: { type: 'string', description: '解压目录（相对模型根目录）。' },
          gguf: { type: 'array', items: { type: 'string' }, description: '解压出的 GGUF 相对路径。' },
          warnings: { type: 'array', items: { type: 'string' }, description: '需要注意的问题。' },
          models: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '导入后可选的模型清单。' },
        },
        required: ['dir', 'gguf', 'warnings', 'models'],
      },
      render: textRender,
    },
    async execute(args) {
      const result = await importZip(String(args?.zipPath ?? ''))
      return { ...result, models: view().models }
    },
  })

  reg({
    name: 'local_models_run',
    description: '用内置 llama.cpp 引擎启动一个已导入的 GGUF 模型（没下载引擎时会先报错，让用户去设置页安装）。启动后模型出现在模型选择器的「内置引擎」分组。',
    parameters: {
      modelId: { type: 'string', required: true, description: 'local_models_state 返回的模型 id' },
    },
    output: { schema: STATE_OUTPUT, render: textRender },
    async execute(args) {
      await engine.ensureRunning(String(args?.modelId ?? ''))
      return view()
    },
  })

  reg({
    name: 'local_models_stop',
    description: '停止内置引擎（释放内存）。',
    parameters: {},
    output: { schema: STATE_OUTPUT, render: textRender },
    async execute() {
      await engine.stop()
      return view()
    },
  })

  return () => {
    for (const dispose of disposers.splice(0)) {
      try {
        dispose()
      } catch {
        /* already released */
      }
    }
  }
}
