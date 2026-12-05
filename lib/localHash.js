/**
 * lib/localHash.js — 本机模型文件的整文件 SHA256 缓存。
 *
 * 为什么按哈希而不是按文件名对：Civitai 的 `/api/v1/models?query=` 只搜模型标题 / 简介，
 * **不搜文件名**；本地文件一旦改过名（中文名、合并版、别人转存），名字搜索必然落空，
 * 「已下载」视图就只剩一片灰块。`/api/v1/model-versions/by-hash/<sha256>` 认整文件哈希，
 * 改过名也照样命中（实测：整文件 SHA256 200；只喂前 1 MB / 前 64 KB 的哈希都是 404）。
 *
 * 6 GB 的 LoRA 全量哈希几秒就完，但没必要每次开面板都算：按「文件名 + 字节数 + mtime」
 * 记账到 `<profile>/.dsh-comfy/local-hashes.json`，文件没动过就一直复用。
 */

import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

import { stateDir } from './state.js'

const FILE = 'local-hashes.json'
const MAX_ENTRIES = 4000

export function hashCacheFile() {
  return path.join(stateDir(), FILE)
}

/** 缓存键：小写 basename（跟 localCatalog / triggers 一致）。 */
export function hashKey(name) {
  return String(name ?? '').split(/[\\/]/).pop().trim().toLowerCase()
}

/** 读缓存：小写文件名 → { sha256, size, mtime, at }。坏文件当空。 */
export function readHashes() {
  let raw
  try {
    raw = JSON.parse(fs.readFileSync(hashCacheFile(), 'utf8'))
  } catch {
    return {}
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out = {}
  for (const [key, value] of Object.entries(raw)) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue
    const sha256 = typeof value.sha256 === 'string' ? value.sha256.toLowerCase() : ''
    if (!/^[0-9a-f]{64}$/.test(sha256)) continue
    out[String(key).toLowerCase()] = {
      sha256,
      size: Number(value.size) || 0,
      mtime: Number(value.mtime) || 0,
      at: Number(value.at) || 0,
    }
  }
  return out
}

function writeHashes(next) {
  try {
    fs.mkdirSync(stateDir(), { recursive: true })
    const target = hashCacheFile()
    const temp = target + '.tmp-' + String(process.pid)
    fs.writeFileSync(temp, JSON.stringify(next) + '\n', 'utf8')
    fs.renameSync(temp, target)
  } catch {
    /* 写不了也照样返回算出来的哈希 */
  }
}

/** `stat` 一次；拿不到或不是普通文件就 null。 */
export function statOf(target) {
  if (typeof target !== 'string' || target.length === 0) return null
  try {
    const stat = fs.statSync(target)
    if (!stat.isFile()) return null
    return { size: stat.size, mtime: Math.round(stat.mtimeMs) }
  } catch {
    return null
  }
}

/** 缓存命中条件：字节数与 mtime 都没变。 */
export function cachedHash(name, stat) {
  if (stat === null || stat === undefined) return null
  const hit = readHashes()[hashKey(name)]
  if (hit === undefined) return null
  if (hit.size !== stat.size || hit.mtime !== stat.mtime) return null
  return hit.sha256
}

/** 流式算整文件 SHA256（不整块读进内存）。 */
export function hashFile(target) {
  return new Promise((resolve, reject) => {
    let hash
    try {
      hash = createHash('sha256')
    } catch (error) {
      reject(error)
      return
    }
    const stream = fs.createReadStream(target, { highWaterMark: 4 * 1024 * 1024 })
    stream.on('error', reject)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolve(hash.digest('hex').toLowerCase()))
  })
}

export function rememberHash(name, sha256, stat) {
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) return
  if (stat === null || stat === undefined) return
  const current = readHashes()
  current[hashKey(name)] = { sha256, size: stat.size, mtime: stat.mtime, at: Date.now() }
  const keys = Object.keys(current)
  if (keys.length > MAX_ENTRIES) {
    for (const key of keys.slice(0, keys.length - MAX_ENTRIES)) delete current[key]
  }
  writeHashes(current)
}

/**
 * 拿一个模型的整文件 SHA256：缓存优先，没算过（或文件变过）才真算。
 * @returns 64 位小写十六进制；文件读不了就 null（调用方退回文件名搜索）。
 */
export async function resolveHash(name, target) {
  const stat = statOf(target)
  if (stat === null) return null
  const hit = cachedHash(name, stat)
  if (hit !== null) return hit
  let sha256
  try {
    sha256 = await hashFile(target)
  } catch {
    return null
  }
  rememberHash(name, sha256, stat)
  return sha256
}
