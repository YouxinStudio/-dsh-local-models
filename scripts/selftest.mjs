/**
 * Offline self-test: no harness needed.
 *
 *   node scripts/selftest.mjs
 *
 * Starts a fake OpenAI-compatible server and drives the adapter, the message
 * mapper, and the chunk protocol against it.
 */
import http from 'node:http'

import { LocalModelsAdapter, ROUTE_ENGINE, ROUTE_LOCAL } from '../src/adapter.js'
import { toChatMessages, toToolDefs } from '../src/messages.js'

let failures = 0
function check(name, condition, detail = '') {
  if (condition) {
    console.log(`ok   ${name}`)
  } else {
    failures += 1
    console.log(`FAIL ${name}${detail === '' ? '' : ` — ${detail}`}`)
  }
}

// ---------------------------------------------------------------- messages
const mapped = toChatMessages([
  { role: 'system', content: [{ type: 'text', text: 'be brief' }] },
  { role: 'user', content: [{ type: 'text', text: 'hi' }] },
  { role: 'assistant', content: [{ type: 'text', text: 'calling' }, { type: 'tool-call', id: 'c1', name: 'look', arguments: '{"q":1}' }] },
  { role: 'tool', content: [{ type: 'tool-result', callId: 'c1', content: [{ type: 'text', text: 'result!' }] }] },
], 'SYS')
check('system prompt leads', mapped[0].role === 'system' && mapped[0].content === 'SYS')
check('history system kept', mapped[1].role === 'system' && mapped[1].content === 'be brief')
check('user text kept', mapped[2].role === 'user' && mapped[2].content === 'hi')
check('assistant tool call kept', mapped[3].tool_calls?.[0]?.function?.name === 'look')
check('tool result mapped', mapped[4].role === 'tool' && mapped[4].content === 'result!')
check('tool defs wrapped', toToolDefs([{ name: 'x', description: 'd', parameters: { type: 'object' } }])[0].function.name === 'x')

// ------------------------------------------------------------ fake server
const server = http.createServer((req, res) => {
  if (req.url === '/v1/models') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: [{ id: 'tiny-model' }] }))
    return
  }
  if (req.url === '/v1/chat/completions') {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      const payload = JSON.parse(body)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const frames = [
        { choices: [{ delta: { content: 'Hel' } }] },
        { choices: [{ delta: { content: 'lo' } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
        { usage: { prompt_tokens: 7, completion_tokens: 2 }, choices: [] },
      ]
      for (const frame of frames) res.write(`data: ${JSON.stringify(frame)}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
      server.lastPayload = payload
    })
    return
  }
  res.writeHead(404)
  res.end()
})

await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const baseURL = `http://127.0.0.1:${port}/v1`

// ---------------------------------------------------------------- adapter
const endpoint = { id: 'ep1', name: 'fake', baseURL, apiKey: '', contextWindow: 4096, enabled: true, models: ['tiny-model'] }
const adapter = new LocalModelsAdapter({
  store: () => ({ endpoints: [endpoint], engine: {}, app: {} }),
  engine: { listModels: () => [], model: () => undefined, stream: () => (async function* empty() {})() },
  appBridge: { listModels: () => [], stream: () => (async function* empty() {})() },
})

const models = await adapter.listModels(ROUTE_LOCAL)
check('adapter lists endpoint models', models.length === 1 && models[0].id === 'ep1:tiny-model', JSON.stringify(models))

const chunks = []
for await (const chunk of adapter.stream({
  provider: ROUTE_LOCAL,
  model: 'ep1:tiny-model',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
})) {
  chunks.push(chunk)
}

const text = chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
const kinds = chunks.map(chunk => chunk.type)
check('streams text deltas', text === 'Hello', text)
check('opens one text block', kinds.filter(kind => kind === 'block-start').length === 1, kinds.join(','))
check('closes with text block', chunks.some(chunk => chunk.type === 'block-end' && chunk.block.type === 'text' && chunk.block.text === 'Hello'))
check('reports usage', chunks.some(chunk => chunk.type === 'usage' && chunk.usage.inputTokens === 7))
check('finishes with stop', chunks.at(-1).type === 'finish' && chunks.at(-1).reason.kind === 'stop', JSON.stringify(chunks.at(-1)))
check('forwards the request model', server.lastPayload?.model === 'tiny-model', server.lastPayload?.model)
check('engine route advertises nothing', (await adapter.listModels(ROUTE_ENGINE)).length === 0)

server.close()
console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) failed`)
process.exit(failures === 0 ? 0 : 1)
