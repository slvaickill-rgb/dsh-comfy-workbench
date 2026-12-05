/**
 * tools/selftest-import.mjs —— 验「放大卡导入图片」的宿主半：不用页面，也不需要 ComfyUI 在跑。
 *
 * 只碰 ComfyUI 的 input 目录：写一张真的 1×1 PNG，验完删掉。
 *   node tools/selftest-import.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { createApi } from '../lib/api.js'

let failures = 0
let checks = 0

function check(name, fn) {
  try {
    fn()
    checks += 1
    console.log('ok   ' + name)
  } catch (error) {
    failures += 1
    console.log('FAIL ' + name + ' → ' + (error && error.message ? error.message : error))
  }
}

function assert(cond, message) {
  if (!cond) throw new Error(message)
}

async function rejects(promise, code) {
  try {
    await promise
  } catch (error) {
    assert(error?.code === code, '错误码 ' + error?.code + '，期望 ' + code)
    return
  }
  throw new Error('本来该报 ' + code + '，却成功了')
}

// 1×1 透明 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
const api = createApi({})
const listed = await api.dirs({ refresh: false })
const inputRoot = listed.inputReal
console.log('input=' + inputRoot + '  service=' + listed.service)

const created = []
try {
  const one = await api.importImage({ name: '放大导入 测试.png', base64: PNG.toString('base64') })
  created.push(one.name)

  check('导入返回落盘名与原始名', () => {
    assert(/^dsh_import_\d+_/.test(one.name), '落盘名没带前缀：' + one.name)
    assert(one.name.endsWith('.png'), '扩展名丢了：' + one.name)
    assert(one.filename === '放大导入 测试.png', '原始名没回传：' + one.filename)
    assert(one.bytes === PNG.length, '字节数不对：' + one.bytes)
  })

  check('文件真的落进 ComfyUI input', () => {
    const file = path.join(inputRoot, one.name)
    assert(fs.existsSync(file), '没找到 ' + file)
    assert(fs.readFileSync(file).equals(PNG), '写进去的字节和原图不一致')
  })

  await rejects(api.importImage({ name: 'x.txt', base64: PNG.toString('base64') }), 'save-target-invalid')
  checks += 1
  console.log('ok   非图片扩展名被拒')

  await rejects(api.importImage({ name: 'x.png', base64: Buffer.from('not an image').toString('base64') }), 'image-invalid')
  checks += 1
  console.log('ok   伪装成 png 的文件被拒')

  await rejects(api.importImage({ name: 'x.png', base64: '' }), 'empty-input')
  checks += 1
  console.log('ok   空内容被拒')
} finally {
  for (const name of created) {
    try {
      fs.rmSync(path.join(inputRoot, name), { force: true })
    } catch {
      /* 清理失败不拖垮结果 */
    }
  }
}

console.log('')
if (failures > 0) {
  console.log('有 ' + failures + ' 项没通过')
  process.exitCode = 1
} else {
  console.log('全部 ' + checks + ' 项通过')
}
