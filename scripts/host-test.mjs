/**
 * Host-half self-test: mounts index.js into a fake cordis context.
 *
 *   node scripts/host-test.mjs
 *
 * Catches registration mistakes (adapter routes, tool schemas, HTTP routes)
 * without restarting the real harness.
 */
import { apply } from '../index.js'

let failures = 0
function check(name, condition, detail = '') {
  if (condition) console.log(`ok   ${name}`)
  else {
    failures += 1
    console.log(`FAIL ${name}${detail === '' ? '' : ` — ${detail}`}`)
  }
}

const registered = { adapters: [], tools: [], routes: [] }

function fakeTools() {
  return {
    register(definition) {
      if (typeof definition?.name !== 'string' || definition.name === '') throw new Error('tool without a name')
      if (typeof definition.description !== 'string' || definition.description === '') throw new Error(`${definition.name}: no description`)
      if (typeof definition.output?.render !== 'function') throw new Error(`${definition.name}: output.render missing`)
      if (typeof definition.output?.schema !== 'object') throw new Error(`${definition.name}: output.schema missing`)
      if (typeof definition.execute !== 'function') throw new Error(`${definition.name}: execute missing`)
      registered.tools.push(definition.name)
      return () => {}
    },
    get() {
      return undefined
    },
  }
}

function fakeWebServer() {
  return {
    register(route) {
      if (typeof route?.path !== 'string') throw new Error('route without a path')
      if (typeof route?.handler !== 'function') throw new Error('route without a handler')
      registered.routes.push(route.path)
      return () => {}
    },
  }
}

const services = { tools: fakeTools(), webServer: fakeWebServer() }

const ctx = {
  tools: services.tools,
  llm: {
    registerAdapter(providers, adapter) {
      for (const method of ['providerInfo', 'providerRetryPolicy', 'listModels', 'resolveModel', 'prepareCall', 'stream']) {
        if (typeof adapter[method] !== 'function') throw new Error(`adapter.${method} missing`)
      }
      registered.adapters.push({ providers, adapter })
      return { replace() {}, dispose() {} }
    },
  },
  get(name) {
    return services[name]
  },
  inject(names, callback) {
    for (const name of names) {
      if (services[name] === undefined) return
    }
    const scoped = {
      ...ctx,
      ...Object.fromEntries(names.map(name => [name, services[name]])),
      effect(fn) {
        fn()
      },
    }
    callback(scoped)
  },
  effect(fn) {
    fn()
  },
  logger: { info() {} },
}

apply(ctx)

check('adapter registered', registered.adapters.length === 1)
const routes = registered.adapters[0]?.providers ?? []
check('three routes', routes.length === 3 && routes.includes('local-models') && routes.includes('local-engine'), routes.join(','))
check('tools registered', registered.tools.length === 6, registered.tools.join(','))
check('settings route mounted', registered.routes.includes('/api/local-models'), registered.routes.join(','))

const adapter = registered.adapters[0].adapter
check('providerInfo names the route', adapter.providerInfo('local-models').name === '本地服务')
check('retry policy is flat', typeof adapter.providerRetryPolicy().initialDelayMs === 'number')

const resolved = await adapter.resolveModel('local-models', 'missing:model')
check('resolveModel tolerates unknown routes', resolved.context.contextWindow > 0 && resolved.provider === 'local-models')

const prepared = await adapter.prepareCall('local-models', 'missing:model')
check('prepareCall returns a stream', typeof prepared.stream === 'function' && prepared.model.id === 'missing:model')

const chunks = []
for await (const chunk of adapter.stream({
  provider: 'local-models',
  model: 'missing:model',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
})) {
  chunks.push(chunk)
}
check('unknown endpoint finishes with an error', chunks.at(-1)?.type === 'finish' && chunks.at(-1).reason.kind === 'error', JSON.stringify(chunks.at(-1)))

console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) failed`)
process.exit(failures === 0 ? 0 : 1)
