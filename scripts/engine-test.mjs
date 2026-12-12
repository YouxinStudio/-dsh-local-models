/**
 * End-to-end engine smoke test (network + CPU).
 *
 *   DSH_HOME=/tmp/lm-test node scripts/engine-test.mjs
 *
 * Downloads the llama.cpp runtime, imports a tiny GGUF through the same zip
 * importer the settings page uses, starts the server, and streams one answer.
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

process.env.DSH_HOME = process.env.DSH_HOME ?? '/tmp/lm-test'

const { Engine, scanModels } = await import('../src/engine.js')
const { importZip } = await import('../src/zip.js')
const { streamChat } = await import('../src/openai.js')
const { dataDir } = await import('../src/paths.js')

const HOME = process.env.DSH_HOME
console.log(`home: ${HOME}`)
fs.mkdirSync(path.join(HOME, 'local-models', 'models'), { recursive: true })

const MODEL_URL = 'https://hf-mirror.com/ggml-org/models/resolve/main/tinyllamas/stories15M-q4_0.gguf'
const ggufPath = path.join(dataDir(), 'stories15M-q4_0.gguf')

if (!fs.existsSync(ggufPath)) {
  console.log('downloading a 19MB test model…')
  const response = await fetch(MODEL_URL)
  if (!response.ok) throw new Error(`model download failed: HTTP ${response.status}`)
  fs.writeFileSync(ggufPath, Buffer.from(await response.arrayBuffer()))
}
console.log(`model: ${ggufPath} (${(fs.statSync(ggufPath).size / 1e6).toFixed(1)}MB)`)

// Pack it into a zip the same way a downloaded model would arrive.
const zipPath = path.join(dataDir(), 'stories15M.zip')
fs.rmSync(zipPath, { force: true })
await new Promise((resolve, reject) => {
  const child = spawn('python3', ['-c', 'import sys,zipfile;z=zipfile.ZipFile(sys.argv[1],"w",zipfile.ZIP_DEFLATED);z.write(sys.argv[2], "stories15M-q4_0.gguf");z.close()', zipPath, ggufPath])
  child.on('error', reject)
  child.on('exit', code => (code === 0 ? resolve() : reject(new Error(`zip failed: ${code}`))))
})
console.log(`zip: ${zipPath}`)

const imported = await importZip(zipPath)
console.log(`imported dir=${imported.dir} gguf=${imported.gguf.join(',')} warnings=${imported.warnings.join('|') || '-'}`)

const store = () => ({
  endpoints: [],
  engine: { port: 8123, threads: 2, contextSize: 512, extraArgs: [] },
  app: {},
})
const engine = new Engine(store)

console.log('installing llama.cpp runtime…')
await engine.installRuntime(message => console.log(`  ${message}`))

const models = scanModels()
console.log(`models found: ${models.map(model => `${model.id} (${model.size})`).join(', ')}`)
const modelId = models[0].id

console.log('starting the engine…')
const baseURL = await engine.ensureRunning(modelId)
console.log(`engine ready at ${baseURL}`)

let answer = ''
for await (const event of streamChat({
  baseURL,
  model: modelId,
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Once upon a time' }] }],
  maxTokens: 48,
  temperature: 0.7,
  timeoutMs: 240000,
})) {
  if (event.t === 'text') answer += event.text
  else if (event.t === 'finish') console.log(`finish: ${JSON.stringify(event.reason)}`)
}
console.log(`answer: ${JSON.stringify(answer.slice(0, 300))}`)

const listing = await (await fetch(`${baseURL}/models`)).json()
console.log(`server models: ${JSON.stringify(listing).slice(0, 200)}`)

await engine.stop()
console.log(answer.trim() === '' ? 'FAILED: empty answer' : 'OK: the engine answered')
