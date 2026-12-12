/**
 * Where this plugin keeps its own data.
 *
 * Everything lives under `$DSH_HOME/local-models` so that a profile reset does
 * not scatter gigabytes of model weights, while a reinstall of the plugin does
 * not lose the imported models either.
 *
 * @module dsh-local-models/src/paths
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** The harness home directory. */
export function homeDir() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim()
  return path.join(os.homedir(), '.dsh')
}

/** Root of this plugin's data. */
export function dataDir() {
  const dir = path.join(homeDir(), 'local-models')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/** Directory holding imported / extracted model trees. */
export function modelsDir() {
  const dir = path.join(dataDir(), 'models')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/** Directory holding the downloaded llama.cpp runtime. */
export function engineDir() {
  const dir = path.join(dataDir(), 'engine')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/** Path of the persisted settings document. */
export function configPath() {
  return path.join(dataDir(), 'config.json')
}

/** Path of the engine's stdout/stderr log. */
export function engineLogPath() {
  return path.join(dataDir(), 'engine.log')
}
