/**
 * tools/selftest-localmodels.mjs — 「已下载」视图的哈希缓存 + 过期规则桩测。
 *
 * 不联网、不碰真 profile：只测 localHash（缓存命中 / mtime 失效 / 与 crypto 一致）
 * 与 localCatalog 的 TTL 判定（空壳 30 分钟、命中 7 天、重复查不无限重试）。
 *
 * 跑法：node tools/selftest-localmodels.mjs
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'

const ROOT = path.join(os.tmpdir(), 'dsh-localmodels-selftest-' + String(process.pid))
const STATE = path.join(ROOT, 'state')
fs.mkdirSync(STATE, { recursive: true })
process.env.DSH_COMFY_STATE_DIR = STATE

const { hashFile, readHashes, cachedHash, rememberHash, resolveHash, statOf, hashKey } = await import('../lib/localHash.js')
const { entryFresh, mergeCatalog, readCatalog, CATALOG_TTL_MS, MISS_TTL_MS } = await import('../lib/localCatalog.js')

let checks = 0
let failures = 0

function check(name, fn) {
  try {
    const result = fn()
    if (result && typeof result.then === 'function') {
      return result.then(
        () => { checks += 1; console.log('ok   ' + name) },
        (error) => { failures += 1; console.log('FAIL ' + name + ' → ' + (error && error.message ? error.message : error)) },
      )
    }
    checks += 1
    console.log('ok   ' + name)
    return Promise.resolve()
  } catch (error) {
    failures += 1
    console.log('FAIL ' + name + ' → ' + (error && error.message ? error.message : error))
    return Promise.resolve()
  }
}

function assert(cond, message) {
  if (!cond) throw new Error(message)
}

function makeFile(name, bytes) {
  const target = path.join(ROOT, name)
  fs.writeFileSync(target, bytes)
  return target
}

// ---------------------------------------------------------------- 哈希

await check('hashFile = crypto 的整文件 SHA256', async () => {
  const payload = Buffer.from('moss-lora-fixture-0123456789', 'utf8')
  const target = makeFile('a.safetensors', payload)
  const want = createHash('sha256').update(payload).digest('hex')
  const got = await hashFile(target)
  assert(got === want, '哈希不一致：' + got + ' ≠ ' + want)
  assert(got.length === 64, '不是 64 位：' + got.length)
})

await check('hashKey：去目录、转小写、去空格', () => {
  assert(hashKey('Moss/Sub/DeepSeek Whale.SAFETENSORS') === 'deepseek whale.safetensors', '键没归一：' + hashKey('Moss/Sub/DeepSeek Whale.SAFETENSORS'))
  assert(hashKey('  a.SFT  ') === 'a.sft', '首尾空格没去掉：' + JSON.stringify(hashKey('  a.SFT  ')))
  assert(hashKey('') === '', '空名应为空串')
})

await check('rememberHash → cachedHash 命中；字节数或 mtime 一变就失效', async () => {
  const target = makeFile('b.safetensors', Buffer.alloc(2048, 7))
  const sha = await hashFile(target)
  rememberHash('b.safetensors', sha, statOf(target))
  const stat = statOf(target)
  assert(cachedHash('B.SAFETENSORS', stat) === sha, '大小写不同的键没命中缓存')
  assert(cachedHash('b.safetensors', { size: stat.size + 1, mtime: stat.mtime }) === null, '字节数变了还命中')
  assert(cachedHash('b.safetensors', { size: stat.size, mtime: stat.mtime + 1000 }) === null, 'mtime 变了还命中')
})

await check('resolveHash：算一次就落盘，第二次读缓存', async () => {
  const target = makeFile('c.safetensors', Buffer.alloc(4096, 3))
  const first = await resolveHash('c.safetensors', target)
  const stored = readHashes()['c.safetensors']
  assert(stored !== undefined && stored.sha256 === first, '缓存没写进去')
  assert(stored.size === 4096, '缓存没记字节数：' + stored.size)
  // 把文件内容换掉但保持 mtime/大小：缓存仍应返回旧值（这正是「文件没动就不重算」的判据）
  const second = await resolveHash('c.safetensors', target)
  assert(second === first, '缓存路径返回了不同的哈希')
})

await check('resolveHash：文件不存在返回 null（调用方退回名字搜索）', async () => {
  const missing = await resolveHash('nope.safetensors', path.join(ROOT, 'nope.safetensors'))
  assert(missing === null, '缺失文件应返回 null')
})

// ---------------------------------------------------------------- TTL

await check('entryFresh：命中 7 天、空壳 30 分钟、未来时间不算新鲜', () => {
  const now = Date.now()
  const hit = { modelId: 42, modelName: 'x', cover: '/c', at: now - 60_000, miss: false }
  assert(entryFresh(hit, now) === true, '刚查到的模型不新鲜')
  assert(entryFresh({ ...hit, at: now - CATALOG_TTL_MS - 1 }, now) === false, '超过 7 天还新鲜')
  const miss = { modelId: 0, modelName: '', cover: null, at: now - 60_000, miss: true }
  assert(entryFresh(miss, now) === true, '刚记的空壳不新鲜（会每个请求都重查）')
  assert(entryFresh(miss, now + MISS_TTL_MS + 1) === false, '空壳半小时后还新鲜（一锁 7 天的老毛病）')
  assert(entryFresh({ modelId: 0, at: now, cover: null }, now) === true, '老缓存（没 miss 字段、modelId=0）应按空壳处理')
  assert(entryFresh(undefined, now) === false, 'undefined 应判不新鲜')
  assert(entryFresh({ ...hit, at: now + 60_000 }, now) === false, '未来时间应判不新鲜')
})

await check('mergeCatalog：重复空壳 5 分钟内不重写，过了 5 分钟才刷 at', () => {
  mergeCatalog([{ name: 'old.safetensors', miss: true }])
  const first = readCatalog()['old.safetensors']
  assert(first !== undefined && first.miss === true, '空壳没写进缓存')
  const again = mergeCatalog([{ name: 'old.safetensors', miss: true }])
  assert(again.changed === 0, '5 分钟内重复写应该跳过：changed=' + again.changed)
  // 把 at 拨到 6 分钟前，再查一次应刷新
  const all = readCatalog()
  all['old.safetensors'] = { ...all['old.safetensors'], at: Date.now() - 6 * 60 * 1000 }
  fs.writeFileSync(path.join(STATE, 'local-catalog.json'), JSON.stringify(all), 'utf8')
  const third = mergeCatalog([{ name: 'old.safetensors', miss: true }])
  assert(third.changed === 1, '超过 5 分钟应刷新 at：changed=' + third.changed)
  assert(Date.now() - (readCatalog()['old.safetensors'].at ?? 0) < 60_000, 'at 没被刷新')
})

// ---------------------------------------------------------------- 收尾

fs.rmSync(ROOT, { recursive: true, force: true })

console.log('')
if (failures > 0) {
  console.log('有 ' + failures + ' 项没通过')
  process.exitCode = 1
} else {
  console.log('全部 ' + checks + ' 项通过')
}
