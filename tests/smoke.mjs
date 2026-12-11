/**
 * 本地冒烟测试（不联网、不碰真实 ~/.dsh）：
 *   DSH_HOME 指向临时目录 → import service.js → 用假 ctx / 假 llm 跑一遍全部路由。
 *
 * 运行：ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" tests/smoke.mjs
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = await mkdtemp(join(tmpdir(), 'dpf-smoke-'))
process.env.DSH_HOME = home

const service = await import('../service.js')

/* ── 假模型：按队列依次返回固定文本 ── */
const replies = []
function queue(text) {
  replies.push(text)
}
function fakeLlm() {
  return {
    stream() {
      const text = replies.length ? replies.shift() : ''
      return (async function* () {
        for (let i = 0; i < text.length; i += 40) {
          yield { type: 'text-delta', index: 0, text: text.slice(i, i + 40) }
        }
        yield { type: 'finish', reason: { type: 'stop' } }
      })()
    },
  }
}

/* ── 假 Host ── */
const routes = new Map()
const ctx = {
  llm: fakeLlm(),
  logger: { info() {} },
  agentDefaultModel: { currentSelection: () => ({ provider: 'demo', model: 'demo-model', reasoningEffort: 'max' }) },
  inject(deps, callback) {
    assert.deepEqual(deps, ['webServer'])
    callback({
      webServer: {
        register(route) {
          assert.equal(route.kind, 'exact')
          assert.ok(route.path.startsWith('/plugins/dsh-prompt-workshop/'), '路由路径应带前导斜杠')
          routes.set(route.path, route.handler)
          return () => routes.delete(route.path)
        },
      },
      effect(fn) {
        fn()
      },
    })
  },
}

function call(path, body) {
  const handler = routes.get(`/plugins/dsh-prompt-workshop${path}`)
  assert.ok(handler, `缺少路由 ${path}`)
  const req = {
    method: body === undefined ? 'GET' : 'POST',
    headers: {},
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(JSON.stringify(body))
    },
  }
  const res = {
    code: 0,
    writeHead(code) {
      this.code = code
    },
    end(raw) {
      this.raw = raw
    },
  }
  return handler(req, res).then(() => {
    const payload = JSON.parse(res.raw)
    return payload
  })
}

async function ok(path, body) {
  const payload = await call(path, body)
  assert.equal(payload.ok, true, `${path} 失败：${payload.error}`)
  return payload
}

async function fail(path, body) {
  const payload = await call(path, body)
  assert.equal(payload.ok, false, `${path} 本应失败却成功了`)
  return String(payload.error)
}

service.apply(ctx)
assert.equal(routes.size, 9, `应注册 9 条路由，实际 ${routes.size}`)

/* 1. health */
const health = await ok('/health')
assert.match(health.dataDir, /dpf-smoke-/)

/* 2. 正常生成 */
queue(
  JSON.stringify({
    intentGuess: 'video',
    versions: [
      { title: '分镜稳', prompt: '版本A：七列分镜表……', notes: ['保留时长', '补音效列'] },
      { title: '氛围版', prompt: '版本B：画面与运镜……', notes: [] },
    ],
  }),
)
const run1 = await ok('/run', { text: '给我一个开箱视频的分镜', intent: 'auto', count: 2, used: 0 })
assert.equal(run1.versions.length, 2)
assert.equal(run1.intent, 'video')
assert.equal(run1.cap, 5)
assert.equal(run1.remaining, 3)
assert.equal(run1.drift, null)
assert.equal(run1.versions[0].title, '分镜稳')

/* 3. 上限拦截 */
const capped = await fail('/run', { text: '再来', count: 2, used: 5 })
assert.match(capped, /已经生成 5 个版本/)

/* 4. 空输入 */
const empty = await fail('/run', { text: '   ', count: 2, used: 0 })
assert.match(empty, /输入框是空的/)

/* 5. 反馈落盘 */
await ok('/feedback', {
  srcText: '给我一个开箱视频的分镜',
  finalText: '版本A：七列分镜表……',
  intent: 'video',
  title: '分镜稳',
  edited: true,
})
const profile1 = await ok('/profile')
assert.equal(profile1.runs, 1)
assert.ok(profile1.keywords.length > 0, '画像应提取到关键词')
const history = await readFile(join(home, 'prompt-workshop', 'history.jsonl'), 'utf8')
assert.ok(history.includes('"kind":"run"') && history.includes('"kind":"apply"'))

/* 6. 设置校验 */
const capBad = await fail('/settings', { cap: 99 })
assert.match(capBad, /1-20/)
const capGood = await ok('/settings', { cap: 3, useMemory: false })
assert.equal(capGood.cap, 3)
assert.equal(capGood.useMemory, false)

/* 7. 无漂移时不允许开闸门 */
const noDrift = await fail('/drift/start', {})
assert.match(noDrift, /没有待确认的漂移/)

/* 8. 压低阈值 → 触发漂移 */
await ok('/settings', { driftThreshold: 0.01 })
queue(JSON.stringify({ intentGuess: 'image', versions: [{ title: '封面', prompt: '封面描述……', notes: [] }] }))
const run2 = await ok('/run', { text: '做一张科技数码风格的封面', intent: 'auto', count: 1, used: 0 })
assert.ok(run2.drift, '应当检测出漂移')
assert.ok(run2.drift.score >= 0.01)

const started = await ok('/drift/start', {})
assert.ok(started.nonce, '应返回确认码')

/* 9. 闸门校验 */
const fast = await fail('/drift/resolve', {
  action: 'confirm',
  nonce: started.nonce,
  gates: [
    { step: 1, at: 1000 },
    { step: 2, at: 1100 },
    { step: 3, at: 1200, typed: '确认优化' },
  ],
})
assert.match(fast, /间隔太短|顺序/)

const noTyped = await fail('/drift/resolve', {
  action: 'confirm',
  nonce: started.nonce,
  gates: [
    { step: 1, at: 1000 },
    { step: 2, at: 4000 },
    { step: 3, at: 7000, typed: '优化' },
  ],
})
assert.match(noTyped, /确认优化/)

const wrongNonce = await fail('/drift/resolve', {
  action: 'confirm',
  nonce: 'forged',
  gates: [
    { step: 1, at: 1000 },
    { step: 2, at: 4000 },
    { step: 3, at: 7000, typed: '确认优化' },
  ],
})
assert.match(wrongNonce, /校验码/)

const resolved = await ok('/drift/resolve', {
  action: 'confirm',
  nonce: started.nonce,
  gates: [
    { step: 1, at: 1000 },
    { step: 2, at: 4000 },
    { step: 3, at: 7000, typed: '确认优化' },
  ],
})
assert.equal(resolved.ready, true)

/* 10. 底层优化：只写插件自己的模板覆盖文件 */
queue(
  JSON.stringify({
    summary: '把视频分镜的时长约束写得更硬',
    core: 'CORE'.padEnd(130, '·'),
    text: 'TEXT'.padEnd(130, '·'),
    image: 'IMAGE'.padEnd(130, '·'),
    video: 'VIDEO'.padEnd(130, '·'),
  }),
)
const deep = await ok('/deep-optimize', { nonce: started.nonce })
assert.equal(deep.templatesVersion, 2)
assert.deepEqual(deep.applied.sort(), ['core', 'image', 'text', 'video'])
const overridden = await readFile(join(home, 'prompt-workshop', 'templates-override', 'rules-video.md'), 'utf8')
assert.ok(overridden.startsWith('VIDEO'))

/* 11. 恢复默认模板 */
const reset = await ok('/reset-templates', {})
assert.equal(reset.templatesVersion, 3)

await rm(home, { recursive: true, force: true })
console.log('SMOKE_OK · 11 组断言全部通过')
