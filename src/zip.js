/**
 * Model zip import.
 *
 * A "local model zip" is whatever the download page handed the user: a bare
 * GGUF, a directory with a GGUF plus tokenizer files, or a vendor bundle with
 * several quantizations inside. Importing therefore means: extract into a
 * directory of its own (never into another model's directory), refuse entries
 * that would escape that directory, and report what was found so the caller can
 * tell a runnable GGUF from an MNN-only bundle.
 *
 * @module dsh-local-models/src/zip
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import { modelsDir } from './paths.js'

const PY_EXTRACT = `
import os, sys, zipfile
archive, target = sys.argv[1], sys.argv[2]
root = os.path.realpath(target)
names = []
with zipfile.ZipFile(archive) as z:
    for info in z.infolist():
        name = info.filename
        dest = os.path.realpath(os.path.join(root, name))
        if dest != root and not dest.startswith(root + os.sep):
            sys.stderr.write('unsafe member: ' + name + '\\n')
            sys.exit(3)
        names.append(name)
    z.extractall(root)
sys.stdout.write('\\n'.join(names))
`

function runPythonExtract(archive, target) {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', ['-c', PY_EXTRACT, archive, target], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', chunk => { out += String(chunk) })
    child.stderr.on('data', chunk => { err += String(chunk) })
    child.on('error', error => reject(new Error(`无法启动 python3 解压：${error.message}`)))
    child.on('exit', code => {
      if (code === 0) resolve(out.split('\n').filter(Boolean))
      else reject(new Error(`解压失败（${code}）：${err.trim().slice(0, 300)}`))
    })
  })
}

function safeSlug(text) {
  return String(text)
    .replace(/\.zip$/i, '')
    .replace(/[^\w.\-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60) || 'model'
}

/**
 * Extract a zip of model weights into its own folder.
 *
 * @param {string} zipPath an absolute path to the archive
 * @returns {Promise<{dir: string, files: string[], gguf: string[], warnings: string[]}>}
 */
export async function importZip(zipPath) {
  if (typeof zipPath !== 'string' || zipPath.trim() === '') throw new Error('需要一个 zip 路径')
  const source = zipPath.trim()
  let stat
  try {
    stat = fs.statSync(source)
  } catch {
    throw new Error(`找不到文件：${source}`)
  }
  if (!stat.isFile()) throw new Error(`不是一个文件：${source}`)
  if (!source.toLowerCase().endsWith('.zip')) throw new Error('目前只支持 .zip 压缩包')

  const root = modelsDir()
  let folder = path.join(root, safeSlug(path.basename(source)))
  let suffix = 1
  while (fs.existsSync(folder)) {
    folder = path.join(root, `${safeSlug(path.basename(source))}-${suffix++}`)
  }
  fs.mkdirSync(folder, { recursive: true })

  const warnings = []
  const files = await runPythonExtract(source, folder)
  const gguf = []
  const others = []
  const walk = (current, depth) => {
    if (depth > 4) return
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full, depth + 1)
      else if (entry.name.toLowerCase().endsWith('.gguf')) gguf.push(path.relative(root, full))
      else others.push(entry.name.toLowerCase())
    }
  }
  walk(folder, 0)
  if (gguf.length === 0) {
    if (others.some(name => name.endsWith('.mnn'))) {
      warnings.push('这是 MNN 格式的模型包，内置 llama.cpp 引擎跑不了它；用 MNN Chat 自己的服务端接入，或改用 GGUF。')
    } else {
      warnings.push('这个包里没有 .gguf 文件，内置引擎无法直接运行。')
    }
  }
  return { dir: path.relative(root, folder) || folder, path: folder, files, gguf, warnings }
}
