/**
 * Local model hub — Host half.
 *
 * Three capabilities behind one plugin:
 *
 * 1. connect OpenAI-compatible servers that already run on this phone or the
 *    LAN and publish them to the harness model picker;
 * 2. import model zips and run their GGUF weights with a llama.cpp engine this
 *    plugin downloads for itself;
 * 3. (experimental) drive the on-device chat apps through the phone tools.
 *
 * The Client half renders the settings page that drives the same store through
 * `/api/local-models`.
 *
 * @module dsh-local-models
 */
import { AppBridge } from './src/apps.js'
import { createApi } from './src/api.js'
import { Engine } from './src/engine.js'
import { LocalModelsAdapter, ROUTE_APP, ROUTE_ENGINE, ROUTE_LOCAL } from './src/adapter.js'
import { store } from './src/store.js'
import { registerTools } from './src/tools.js'

export const name = 'local-models'

/**
 * `llm` is the point of this plugin; `tools` is how the model drives it, and
 * declaring both keeps every registration in this plugin's own fiber layer —
 * a deferred `ctx.inject(['tools'])` registers into a child scope the agents
 * never inherit.
 */
export const inject = ['llm', 'tools']

export function apply(ctx) {
  const log = message => {
    try {
      ctx.logger?.info?.(`local-models: ${message}`)
    } catch {
      /* logging is observational */
    }
  }

  const document = store.load()
  const engine = new Engine(() => store.get())
  const appBridge = new AppBridge(() => store.get(), () => ctx.get('tools'))
  const adapter = new LocalModelsAdapter({
    store: () => store.get(),
    engine,
    appBridge,
    warn: message => log(String(message)),
  })

  const routes = [ROUTE_LOCAL, ROUTE_ENGINE, ROUTE_APP]
  const registration = ctx.llm.registerAdapter(routes, adapter)
  ctx.effect(() => () => {
    registration?.dispose?.()
    void engine.stop()
  }, 'local-models: adapter and engine')

  ctx.effect(() => {
    const dispose = registerTools(ctx, { store, engine, adapter, appBridge })
    return typeof dispose === 'function' ? dispose : () => {}
  }, 'local-models: tools')
  log('tools registered')

  ctx.inject(['webServer'], scoped => {
    const server = scoped.webServer
    const handler = createApi({ store, engine, appBridge, adapter, log })
    scoped.effect(
      () => server.register({ kind: 'prefix', path: '/api/local-models', handler }),
      'local-models: settings api',
    )
    log('settings API mounted at /api/local-models')
  })

  log(`ready with ${document.endpoints.length} endpoint(s)`)
}
