/**
 * Publish the checkout to GitHub through the REST API.
 *
 * `git push` over HTTPS has been failing here with connection timeouts while
 * api.github.com answers fine, so the upload goes through the Git Data API:
 * blobs -> tree -> commit -> ref. Idempotent: running it twice just adds
 * another commit with the same content.
 *
 *   node scripts/publish-via-api.mjs [owner/repo]
 */
import fs from 'node:fs'
import path from 'node:path'

const TOKEN = fs.readFileSync('/root/.gh-token', 'utf8').trim()
const TARGET = process.argv[2] ?? 'YouxinStudio/-dsh-local-models'
const ROOT = path.resolve(import.meta.dirname, '..', '..', 'dsh-local-models')
const SKIP = new Set(['.git', 'node_modules'])

const headers = {
  authorization: `token ${TOKEN}`,
  accept: 'application/vnd.github+json',
  'content-type': 'application/json',
  'user-agent': 'dsh-local-models-publisher',
}

async function api(method, route, body) {
  const response = await fetch(`https://api.github.com${route}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let json
  try {
    json = text === '' ? undefined : JSON.parse(text)
  } catch {
    json = undefined
  }
  if (!response.ok) {
    throw new Error(`${method} ${route} -> ${response.status}: ${json?.message ?? text.slice(0, 200)}`)
  }
  return json
}

function collect(dir) {
  const files = []
  const walk = (current, depth) => {
    if (depth > 4) return
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (SKIP.has(entry.name)) continue
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full, depth + 1)
      else files.push({ path: path.relative(ROOT, full).split(path.sep).join('/'), full })
    }
  }
  walk(dir, 0)
  return files.sort((a, b) => a.path.localeCompare(b.path))
}

const files = collect(ROOT)
console.log(`publishing ${files.length} files to ${TARGET}`)

/**
 * A brand-new repository has no commit, and the Git Data API refuses to create
 * blobs in that state ("Git Repository is empty"). One file through the
 * Contents API creates the initial commit; everything else follows.
 */
async function bootstrapIfEmpty() {
  try {
    await api('GET', `/repos/${TARGET}/git/ref/heads/main`)
    return false
  } catch {
    const readme = files.find(file => file.path === 'README.md') ?? files[0]
    await api('PUT', `/repos/${TARGET}/contents/${readme.path}`, {
      message: 'Initial commit',
      content: fs.readFileSync(readme.full).toString('base64'),
      branch: 'main',
    })
    console.log(`  bootstrapped with ${readme.path}`)
    return true
  }
}

await bootstrapIfEmpty()

const blobs = []
for (const file of files) {
  const blob = await api('POST', `/repos/${TARGET}/git/blobs`, {
    content: fs.readFileSync(file.full).toString('base64'),
    encoding: 'base64',
  })
  blobs.push({ path: file.path, mode: '100644', type: 'blob', sha: blob.sha })
  console.log(`  blob ${file.path}`)
}

const tree = await api('POST', `/repos/${TARGET}/git/trees`, { tree: blobs })

let parent
try {
  const ref = await api('GET', `/repos/${TARGET}/git/ref/heads/main`)
  parent = ref.object.sha
} catch {
  parent = undefined
}

const commit = await api('POST', `/repos/${TARGET}/git/commits`, {
  message: 'dsh-local-models 1.0.0: local model hub for DeepSeek Harness\n\n- OpenAI-compatible endpoint adapter (probe, stream, tool calls, usage)\n- model zip import + bundled llama.cpp engine (download, resume, spawn, health check)\n- experimental phone-app bridge through mcp__phone__* tools\n- settings page (settings.section), 6 agent tools, trust-fenced /api/local-models',
  tree: tree.sha,
  ...(parent === undefined ? {} : { parents: [parent] }),
})

if (parent === undefined) {
  await api('POST', `/repos/${TARGET}/git/refs`, { ref: 'refs/heads/main', sha: commit.sha })
} else {
  await api('PATCH', `/repos/${TARGET}/git/refs/heads/main`, { sha: commit.sha, force: false })
}

console.log(`commit ${commit.sha}`)
const listed = await api('GET', `/repos/${TARGET}/git/trees/${tree.sha}?recursive=1`)
console.log(`remote tree has ${(listed.tree ?? []).filter(entry => entry.type === 'blob').length} blobs`)
