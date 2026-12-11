/**
 * 提示词工坊 · Host 服务
 *
 * 职责：
 *  1. 用用户现有的模型额度把草稿改写成结构化提示词（不额外配 Key）；
 *  2. 在 DSH 数据目录里维护「偏好画像」（关键词、意图分布、形态变化）；
 *  3. 向 Client 暴露同源 HTTP 路由（浏览器侧只用 fetch，不 require 任何 Harness 包）；
 *  4. 检测偏好漂移，并支持三道闸门确认后的底层模板重写。
 */

import { appendFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-prompt-workshop'

export const inject = ['llm']

const ROUTE_BASE = '/plugins/dsh-prompt-workshop'
const MAX_INPUT = 8000
const DEFAULT_CAP = 5
const DEFAULT_DRIFT = 0.45
const MAX_VERSIONS_PER_RUN = 5

/* ───────────────────────────── 数据目录 ───────────────────────────── */

function homeDir() {
  return process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
}

function dataDir() {
  return join(homeDir(), 'prompt-workshop')
}

const FILE = {
  state: () => join(dataDir(), 'state.json'),
  profile: () => join(dataDir(), 'profile.json'),
  history: () => join(dataDir(), 'history.jsonl'),
  override: (name) => join(dataDir(), 'templates-override', `${name}.md`),
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return fallback
  }
}

async function writeJson(file, value) {
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

async function appendLine(file, value) {
  await mkdir(dirname(file), { recursive: true })
  await appendFile(file, `${JSON.stringify(value)}\n`, 'utf8')
}

/* ───────────────────────────── 模板 ───────────────────────────── */

const TEMPLATES = ['core', 'rules-text', 'rules-image', 'rules-video', 'rules-router']
const bundled = new Map()

async function loadBundledTemplates() {
  if (bundled.size) return bundled
  const base = join(dirname(fileURLToPath(import.meta.url)), 'templates')
  for (const key of TEMPLATES) {
    try {
      bundled.set(key, await readFile(join(base, `${key}.md`), 'utf8'))
    } catch {
      bundled.set(key, '')
    }
  }
  return bundled
}

async function template(key) {
  try {
    return await readFile(FILE.override(key), 'utf8')
  } catch {
    const all = await loadBundledTemplates()
    return all.get(key) ?? ''
  }
}

async function overrideList() {
  try {
    return (await readdir(join(dataDir(), 'templates-override'))).filter((f) => f.endsWith('.md'))
  } catch {
    return []
  }
}

/* ───────────────────────────── 状态 / 画像 ───────────────────────────── */

const EMPTY_PROFILE = () => ({
  version: 1,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  templatesVersion: 1,
  runs: 0,
  intents: { text: 0, image: 0, video: 0 },
  keywords: {},
  shape: { srcLen: 0, finalLen: 0, samples: 0, edits: 0, applies: 0 },
  accepted: [],
})

const EMPTY_STATE = () => ({
  cap: DEFAULT_CAP,
  driftThreshold: DEFAULT_DRIFT,
  model: null,
  baseline: null,
  lastSnapshot: null,
  pendingDrift: null,
  lastDeepOptimize: null,
  useMemory: true,
})

async function loadProfile() {
  const p = await readJson(FILE.profile(), null)
  return p && typeof p === 'object' ? { ...EMPTY_PROFILE(), ...p } : EMPTY_PROFILE()
}

async function loadState() {
  const s = await readJson(FILE.state(), null)
  return s && typeof s === 'object' ? { ...EMPTY_STATE(), ...s } : EMPTY_STATE()
}

/* ───────────────────────────── 语言特征抽取 ───────────────────────────── */

const STOP = new Set([
  '这个', '那个', '我们', '你们', '他们', '自己', '什么', '怎么', '然后', '所以', '但是',
  '因为', '如果', '可以', '需要', '一个', '一些', '现在', '就是', '还是', '已经', '没有',
  '这样', '那样', '感觉', '觉得', '应该', '可能', '比较', '非常', '特别', '还有', '以及',
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'you', 'are', 'was',
])

const CJK = /[\u3400-\u9fff]/

function bump(map, key, weight) {
  map.set(key, (map.get(key) ?? 0) + weight)
}

function tokenize(text) {
  const out = new Map()
  const raw = String(text ?? '').split(/[^\p{L}\p{N}]+/u)
  for (const word of raw) {
    if (!word) continue
    if (CJK.test(word)) {
      if (word.length < 2 || word.length > 12) continue
      if (STOP.has(word)) continue
      bump(out, word, 1)
      if (word.length >= 6) {
        for (let i = 0; i + 4 <= word.length && i < 12; i += 2) {
          const gram = word.slice(i, i + 4)
          if (!STOP.has(gram)) bump(out, gram, 0.35)
        }
      }
    } else {
      if (word.length < 3 || STOP.has(word.toLowerCase())) continue
      bump(out, word.toLowerCase(), 1)
    }
  }
  return out
}

function mergeKeywords(profile, counts, intent, now) {
  for (const [word, weight] of counts) {
    const entry = profile.keywords[word] ?? { n: 0, last: now, intents: {} }
    entry.n = Number((entry.n * 0.96 + weight).toFixed(3))
    entry.last = now
    if (intent) entry.intents[intent] = (entry.intents[intent] ?? 0) + 1
    profile.keywords[word] = entry
  }
  const ranked = Object.entries(profile.keywords)
    .sort((a, b) => b[1].n - a[1].n)
    .slice(0, 80)
  profile.keywords = Object.fromEntries(ranked)
}

function topKeywords(profile, n = 15) {
  return Object.entries(profile.keywords)
    .sort((a, b) => b[1].n - a[1].n)
    .slice(0, n)
    .map(([word]) => word)
}

function intentShare(profile) {
  const total = profile.intents.text + profile.intents.image + profile.intents.video
  if (!total) return null
  return {
    text: profile.intents.text / total,
    image: profile.intents.image / total,
    video: profile.intents.video / total,
  }
}

function shapeOf(profile) {
  const s = profile.shape
  if (!s.samples) return null
  return {
    srcLen: s.srcLen / s.samples,
    finalLen: s.finalLen / Math.max(1, s.applies),
    expansion: s.applies ? s.finalLen / Math.max(1, s.srcLen) : 1,
    editRate: s.applies ? s.edits / s.applies : 0,
  }
}

function cosineDistance(a, b) {
  let dot = 0
  let na = 0
  let nb = 0
  for (const k of ['text', 'image', 'video']) {
    const x = a?.[k] ?? 0
    const y = b?.[k] ?? 0
    dot += x * y
    na += x * x
    nb += y * y
  }
  if (!na || !nb) return 0
  return 1 - dot / Math.sqrt(na * nb)
}

function jaccardDistance(a = [], b = []) {
  if (!a.length || !b.length) return 0
  const A = new Set(a)
  const B = new Set(b)
  let shared = 0
  for (const x of A) if (B.has(x)) shared += 1
  return 1 - shared / (A.size + B.size - shared)
}

function shapeDistance(a, b) {
  if (!a || !b) return 0
  const da = Math.abs(Math.log(1 + a.srcLen) - Math.log(1 + b.srcLen)) / 2
  const de = Math.abs((a.expansion || 1) - (b.expansion || 1)) / 3
  return Math.min(1, da * 0.6 + de * 0.4)
}

function snapshotOf(profile) {
  return {
    intents: intentShare(profile) ?? { text: 0, image: 0, video: 0 },
    keywords: topKeywords(profile, 15),
    shape: shapeOf(profile) ?? { srcLen: 0, expansion: 1 },
  }
}

function driftScore(profile, baseline) {
  if (!baseline) return { score: 0, signals: [] }
  const signals = []
  const intent = cosineDistance(intentShare(profile), baseline.intents)
  if (intent > 0.25) signals.push('意图分布偏移')
  const kw = jaccardDistance(topKeywords(profile, 15), baseline.keywords)
  if (kw > 0.4) signals.push('高频词更换')
  const shape = shapeDistance(shapeOf(profile), baseline.shape)
  if (shape > 0.3) signals.push('输入长度或扩写幅度变化')
  const score = Number((intent * 0.4 + kw * 0.4 + shape * 0.2).toFixed(3))
  return { score, signals }
}

function digestOf(profile) {
  const kws = Object.entries(profile.keywords)
    .sort((a, b) => b[1].n - a[1].n)
    .slice(0, 12)
    .map(([word, meta]) => `${word}(${Math.round(meta.n)})`)
  const share = intentShare(profile)
  const shape = shapeOf(profile)
  const lines = []
  if (kws.length) lines.push(`- 高频关键词：${kws.join('、')}`)
  if (share) {
    const label = { text: '文本', image: '图片', video: '视频' }
    const ranked = Object.entries(share).sort((a, b) => b[1] - a[1])
    lines.push(`- 意图分布：${ranked.map(([k, v]) => `${label[k]} ${Math.round(v * 100)}%`).join(' / ')}`)
  }
  const structures = Object.entries(profile.intents)
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1])
  if (structures.length) {
    lines.push(`- 最常让我处理的类型：${{ text: '脚本与文案', image: '封面与素材', video: '分镜与拆解' }[structures[0][0]]}`)
  }
  if (shape) {
    lines.push(`- 平均原始长度 ${Math.round(shape.srcLen)} 字，常用改写幅度约 ${shape.expansion.toFixed(1)} 倍`)
    if (shape.editRate > 0.55) lines.push('- 我经常在应用前手动删减：正文要更短更紧，少铺垫')
    if (shape.editRate > 0 && shape.editRate < 0.2) lines.push('- 我基本不手动改：直接给可用的成稿，不必留占位')
  }
  const recent = (profile.accepted ?? []).slice(-3).reverse()
  if (recent.length) {
    lines.push('- 最近接受过的成品标签：')
    for (const item of recent) lines.push(`  · [${item.intent}] ${item.title}｜${item.excerpt}`)
  }
  return lines.join('\n')
}

/* ───────────────────────────── 提示词装配 ───────────────────────────── */

const INTENT_LABEL = { text: '文本', image: '图片', video: '视频', auto: '自动判断' }

const VERSION_ROLES = {
  text: [
    '保真版：只补结构和缺失槽位，尽量保留原有措辞与语序',
    '加固版：补齐受众、平台规格、约束与验收标准，可直接发给执行者',
    '收紧版：信息密度优先，砍掉铺垫与重复，语句更短更有钩子',
    '深解析版：把内容拆成机制、论据、边界，适合知识类深讲',
    '换视角版：换一个切入角度（反例、对比、观众疑问）重新组织',
  ],
  image: [
    '写实版：摄影质感，光位与器材感明确',
    '海报版：主体居中，标题区留白，商业封面感',
    '渲染版：3D / CG 质感，材质与反光细节优先',
    '融合版：强调前景抠图与背景环境的融合、光影一致性',
    '电影版：低角度、轮廓光、浅景深，剧照感',
  ],
  video: [
    '概念验证版：6-8 镜，15-30 秒，只为验证核心假设',
    '完整版：12-20 镜，含开场 3 秒钩子的三个备选',
    '节奏版：强调卡点与转场，单镜 1.5-3 秒',
    '素材版：以「需要生成哪些画面素材」为组织方式',
    '拆解版：先拆既有结构再给可复用套路',
  ],
  auto: [
    '保真版：按最贴近的意图最小改动机结构',
    '加固版：补齐所有可执行槽位与验收标准',
    '收紧版：信息密度优先，去掉一切铺垫',
    '视觉版：把抽象描述转成看得见的画面语言',
    '换角度版：换一种组织策略重写',
  ],
}

function versionRoles(intent, count) {
  const pool = VERSION_ROLES[intent] ?? VERSION_ROLES.auto
  const picked = []
  for (let i = 0; i < count; i += 1) picked.push(`${i + 1}. ${pool[i % pool.length]}`)
  return picked.join('\n')
}

async function buildRequest({ text, intent, count, digest, extra }) {
  const core = await template('core')
  const rulesKey = intent === 'auto' ? 'rules-router' : `rules-${intent}`
  const rules = await template(rulesKey)
  const blocks = [
    `【意图】${INTENT_LABEL[intent] ?? '自动判断'}`,
    `【本次生成版本数】${count}`,
    `【版本角色】\n${versionRoles(intent, count)}`,
  ]
  if (digest) blocks.push(`【我的偏好画像】\n${digest}`)
  if (rules) blocks.push(`【规则模块】\n${rules}`)
  if (extra?.trim()) blocks.push(`【本次额外要求】\n${extra.trim().slice(0, 600)}`)
  blocks.push(`【原始提示词】\n${text}`)
  return { system: core, user: blocks.join('\n\n') }
}

/* ───────────────────────────── 模型调用 ───────────────────────────── */

function stripFence(raw) {
  let body = String(raw ?? '').trim()
  const fence = body.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) body = fence[1].trim()
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start >= 0 && end > start) body = body.slice(start, end + 1)
  return body
}

function normalizeVersions(parsed, count) {
  const list = Array.isArray(parsed?.versions) ? parsed.versions : []
  const versions = []
  for (const item of list.slice(0, count)) {
    const prompt = String(item?.prompt ?? '').trim()
    if (!prompt) continue
    versions.push({
      title: String(item?.title ?? '版本').slice(0, 12).trim() || '版本',
      prompt,
      notes: Array.isArray(item?.notes)
        ? item.notes.map((n) => String(n).slice(0, 60)).filter(Boolean).slice(0, 5)
        : [],
    })
  }
  return versions
}

async function callModel(ctx, { system, user, signal, maxTokens = 4096, temperature = 0.8, selection: chosen }) {
  const selection = chosen ?? readSelection(ctx)
  const chunks = ctx.llm.stream({
    provider: selection.provider,
    model: selection.model,
    ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
    system,
    messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
    temperature,
    maxTokens,
    signal,
  })
  let out = ''
  let failure = null
  for await (const chunk of chunks) {
    if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') out += chunk.text
    else if (chunk?.type === 'finish' && chunk.reason && typeof chunk.reason === 'object' && chunk.reason.type === 'error') {
      failure = chunk.reason
    }
  }
  if (!out.trim() && failure) throw new Error(failure.message ?? '模型调用失败')
  if (!out.trim()) throw new Error('模型没有返回内容')
  return out
}

function parseModelRef(value) {
  const text = String(value ?? '').trim()
  const at = text.indexOf('/')
  if (at <= 0) return null
  return { provider: text.slice(0, at), model: text.slice(at + 1) }
}

function readSelection(ctx, state) {
  const override = parseModelRef(state?.model)
  if (override) return override
  try {
    const current = ctx.agentDefaultModel?.currentSelection?.()
    if (current?.provider && current?.model) {
      return {
        provider: current.provider,
        model: current.model,
        reasoningEffort: current.reasoningEffort,
      }
    }
  } catch {
    /* 退回默认路由 */
  }
  return { provider: 'deepseek-account', model: 'deepseek-flash' }
}

/* ───────────────────────────── HTTP ───────────────────────────── */

function send(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(body)
}

function sameOrigin(req) {
  const origin = req.headers.origin
  if (!origin) return true
  try {
    const host = req.headers.host
    return origin === `http://${host}` || origin === `https://${host}`
  } catch {
    return false
  }
}

async function readBody(req, limit = MAX_INPUT * 4) {
  const parts = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('请求体过大')
    parts.push(chunk)
  }
  if (!parts.length) return {}
  return JSON.parse(Buffer.concat(parts).toString('utf8'))
}

function makeHandler(route) {
  return async (req, res) => {
    if (!sameOrigin(req)) return send(res, 403, { ok: false, error: 'origin-rejected' })
    try {
      const body = req.method === 'POST' ? await readBody(req) : {}
      const result = await route(body, req)
      send(res, 200, { ok: true, ...result })
    } catch (error) {
      send(res, 200, { ok: false, error: String(error?.message ?? error) })
    }
  }
}

/* ───────────────────────────── 业务 ───────────────────────────── */

async function handleRun(ctx, body) {
  const text = String(body.text ?? '').trim()
  if (!text) throw new Error('输入框是空的，先写下你想要的东西')
  if (text.length > MAX_INPUT) throw new Error(`内容太长（${text.length} 字），请控制在 ${MAX_INPUT} 字以内`)

  const state = await loadState()
  const profile = await loadProfile()
  const started = String(body.intent ?? 'auto')
  const intent = ['text', 'image', 'video'].includes(started) ? started : 'auto'
  const requested = Math.max(1, Math.min(MAX_VERSIONS_PER_RUN, Number(body.count) || 2))
  const used = Math.max(0, Number(body.used) || 0)
  const remaining = Math.max(0, state.cap - used)
  if (remaining <= 0) throw new Error(`这条提示词已经生成 ${state.cap} 个版本了，换一段新内容再试`)
  const count = Math.min(requested, remaining)

  const digest = state.useMemory === false ? '' : digestOf(profile)
  const built = await buildRequest({ text, intent, count, digest, extra: body.extra })
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 180_000)
  let raw
  try {
    raw = await callModel(ctx, { ...built, signal: controller.signal, selection: readSelection(ctx, state) })
  } finally {
    clearTimeout(timer)
  }

  let parsed
  try {
    parsed = JSON.parse(stripFence(raw))
  } catch {
    parsed = { versions: [{ title: '整段成稿', prompt: stripFence(raw), notes: ['模型未按 JSON 返回，已整段保留'] }] }
  }
  const versions = normalizeVersions(parsed, count)
  if (!versions.length) throw new Error('模型这次没给出可用版本，请再试一次')
  const guess = ['text', 'image', 'video'].includes(parsed?.intentGuess) ? parsed.intentGuess : null

  /* 每次请求都并入画像（不只是点「应用」时），这样漂移判断和记忆都跟得上真实使用。 */
  const effectiveIntent = intent === 'auto' ? guess ?? 'text' : intent
  const now = new Date().toISOString()
  mergeKeywords(profile, tokenize(text), effectiveIntent, now)
  profile.intents[effectiveIntent] += 1
  profile.shape.samples += 1
  profile.shape.srcLen += text.length
  profile.runs += 1
  profile.updatedAt = now
  await writeJson(FILE.profile(), profile)
  await appendLine(FILE.history(), {
    at: new Date().toISOString(),
    kind: 'run',
    intent: intent === 'auto' ? guess ?? 'auto' : intent,
    srcLen: text.length,
    versions: versions.length,
  })

  const prev = state.lastSnapshot
  const drift = prev ? driftScore(profile, prev) : { score: 0, signals: [] }
  state.lastSnapshot = snapshotOf(profile)
  if (prev && drift.score >= state.driftThreshold && !state.pendingDrift) {
    state.pendingDrift = {
      at: new Date().toISOString(),
      score: drift.score,
      signals: drift.signals,
      nonce: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
    }
  }
  await writeJson(FILE.state(), state)

  return {
    intent: intent === 'auto' ? guess ?? 'auto' : intent,
    intentGuess: guess,
    versions,
    cap: state.cap,
    used: used + versions.length,
    remaining: Math.max(0, state.cap - used - versions.length),
    drift: state.pendingDrift ? { score: state.pendingDrift.score, signals: state.pendingDrift.signals } : null,
  }
}

async function handleFeedback(body) {
  const profile = await loadProfile()
  const now = new Date().toISOString()
  const intent = ['text', 'image', 'video'].includes(body.intent) ? body.intent : null
  const srcText = String(body.srcText ?? '').slice(0, MAX_INPUT)
  const finalText = String(body.finalText ?? '').slice(0, MAX_INPUT * 2)
  if (!finalText) throw new Error('没有可学习的内容')

  mergeKeywords(profile, tokenize(srcText), intent, now)
  mergeKeywords(profile, tokenize(finalText), intent, now)
  profile.shape.samples += 1
  profile.shape.srcLen += srcText.length
  profile.shape.applies += 1
  profile.shape.finalLen += finalText.length
  if (body.edited === true) profile.shape.edits += 1
  profile.accepted.push({
    at: now,
    intent: intent ?? 'text',
    title: String(body.title ?? '未命名').slice(0, 12),
    excerpt: finalText.replace(/\s+/g, ' ').slice(0, 60),
  })
  profile.accepted = profile.accepted.slice(-40)
  profile.updatedAt = now
  await writeJson(FILE.profile(), profile)
  await appendLine(FILE.history(), {
    at: now,
    kind: 'apply',
    intent: intent ?? 'auto',
    srcLen: srcText.length,
    finalLen: finalText.length,
    edited: body.edited === true,
  })
  return { digest: digestOf(profile), runs: profile.runs, templatesVersion: profile.templatesVersion }
}

async function handleProfile() {
  const [profile, state] = await Promise.all([loadProfile(), loadState()])
  return {
    digest: digestOf(profile),
    runs: profile.runs,
    intents: profile.intents,
    keywords: topKeywords(profile, 20),
    templatesVersion: profile.templatesVersion,
    overrides: await overrideList(),
    cap: state.cap,
    driftThreshold: state.driftThreshold,
    pendingDrift: state.pendingDrift,
    lastDeepOptimize: state.lastDeepOptimize,
  }
}

async function handleSettings(body) {
  const state = await loadState()
  if (body.cap !== undefined) {
    const cap = Math.round(Number(body.cap))
    if (!Number.isFinite(cap) || cap < 1 || cap > 20) throw new Error('上限需要在 1-20 之间')
    state.cap = cap
  }
  if (body.driftThreshold !== undefined) {
    const value = Number(body.driftThreshold)
    if (!Number.isFinite(value) || value <= 0 || value >= 1) throw new Error('阈值需要在 0-1 之间')
    state.driftThreshold = value
  }
  if (body.useMemory !== undefined) state.useMemory = body.useMemory !== false
  if (body.model !== undefined) state.model = String(body.model).slice(0, 80) || null
  await writeJson(FILE.state(), state)
  return { cap: state.cap, driftThreshold: state.driftThreshold, useMemory: state.useMemory !== false }
}

async function handleDriftStart() {
  const state = await loadState()
  if (!state.pendingDrift) throw new Error('当前没有待确认的漂移')
  return { nonce: state.pendingDrift.nonce, score: state.pendingDrift.score, signals: state.pendingDrift.signals }
}

async function handleDriftResolve(body) {
  const state = await loadState()
  if (!state.pendingDrift) throw new Error('当前没有待确认的漂移')
  if (body.action === 'dismiss') {
    state.pendingDrift = null
    await writeJson(FILE.state(), state)
    return { resolved: 'dismissed' }
  }
  if (body.action !== 'confirm') throw new Error('未知操作')
  if (body.nonce !== state.pendingDrift.nonce) throw new Error('校验码不匹配，请重新走一遍确认')
  const gates = Array.isArray(body.gates) ? body.gates : []
  const steps = gates.map((g) => Number(g?.step))
  if (steps.length !== 3 || steps[0] !== 1 || steps[1] !== 2 || steps[2] !== 3) {
    throw new Error('三道闸门必须按顺序全部通过')
  }
  for (let i = 1; i < gates.length; i += 1) {
    if (Number(gates[i].at) - Number(gates[i - 1].at) < 2500) {
      throw new Error('确认间隔太短，疑似误触，请重新确认')
    }
  }
  if (!gates[2].typed || String(gates[2].typed).trim() !== '确认优化') {
    throw new Error('第三道闸门需要手动输入「确认优化」')
  }
  return { ready: true }
}

async function handleDeepOptimize(ctx, body) {
  const state = await loadState()
  if (state.pendingDrift && body.nonce !== state.pendingDrift.nonce) {
    throw new Error('确认码不匹配')
  }
  const profile = await loadProfile()
  const current = {
    core: await template('core'),
    text: await template('rules-text'),
    image: await template('rules-image'),
    video: await template('rules-video'),
  }
  const system = [
    '你是一名提示词工程编辑，正在为用户长期使用的「提示词优化器」升级底层规则模板。',
    '输入：用户的历史偏好画像、最近接受过的成品、以及现有的四个规则模板。',
    '输出：只输出 JSON，不要代码围栏，不要解释。',
    '要求：保留模板原有结构与标题；只做有证据支撑的调整（画像里反复出现的词、形态变化、被手动删减的习惯）；',
    '新增规则必须具体可判定，不要写空话；每个模板长度控制在原文 ±30% 以内。',
    'JSON 形状：{"summary":"一句话说明本次改了什么","core":"...","text":"...","image":"...","video":"..."}',
  ].join('\n')
  const user = [
    `【偏好画像】\n${digestOf(profile) || '（暂无足够数据）'}`,
    `【意图计数】文本 ${profile.intents.text} / 图片 ${profile.intents.image} / 视频 ${profile.intents.video}`,
    `【最近接受】\n${(profile.accepted ?? []).slice(-8).map((a) => `- [${a.intent}] ${a.title}｜${a.excerpt}`).join('\n') || '（无）'}`,
    `【现有模板 core】\n${current.core}`,
    `【现有模板 文本】\n${current.text}`,
    `【现有模板 图片】\n${current.image}`,
    `【现有模板 视频】\n${current.video}`,
  ].join('\n\n')

  const raw = await callModel(ctx, {
    system,
    user,
    signal: AbortSignal.timeout(180_000),
    selection: readSelection(ctx, state),
    maxTokens: 6000,
    temperature: 0.5,
  })
  let parsed
  try {
    parsed = JSON.parse(stripFence(raw))
  } catch {
    throw new Error('模型没有返回可解析的模板，未做任何改动')
  }
  const next = {}
  for (const key of ['core', 'text', 'image', 'video']) {
    const value = String(parsed?.[key] ?? '').trim()
    if (value.length > 120) next[key] = value
  }
  if (!Object.keys(next).length) throw new Error('模型返回的模板为空，未做任何改动')

  await mkdir(join(dataDir(), 'templates-override'), { recursive: true })
  const stamp = new Date().toISOString()
  for (const [key, value] of Object.entries(next)) {
    await writeFile(FILE.override(key === 'core' ? 'core' : `rules-${key}`), `${value}\n`, 'utf8')
  }
  profile.templatesVersion += 1
  profile.updatedAt = stamp
  await writeJson(FILE.profile(), profile)
  state.pendingDrift = null
  state.lastSnapshot = snapshotOf(profile)
  state.lastDeepOptimize = { at: stamp, version: profile.templatesVersion, summary: String(parsed?.summary ?? '') }
  await writeJson(FILE.state(), state)
  return {
    templatesVersion: profile.templatesVersion,
    summary: String(parsed?.summary ?? ''),
    applied: Object.keys(next),
  }
}

async function handleResetTemplates() {
  await rm(join(dataDir(), 'templates-override'), { recursive: true, force: true })
  const profile = await loadProfile()
  profile.templatesVersion += 1
  await writeJson(FILE.profile(), profile)
  return { templatesVersion: profile.templatesVersion }
}

/* ───────────────────────────── 插件入口 ───────────────────────────── */

export function apply(ctx) {
  const routes = {
    '/health': () => ({ version: 1, dataDir: dataDir() }),
    '/run': (body) => handleRun(ctx, body),
    '/feedback': (body) => handleFeedback(body),
    '/profile': () => handleProfile(),
    '/settings': (body) => handleSettings(body),
    '/drift/start': () => handleDriftStart(),
    '/drift/resolve': (body) => handleDriftResolve(body),
    '/deep-optimize': (body) => handleDeepOptimize(ctx, body),
    '/reset-templates': () => handleResetTemplates(),
  }

  ctx.inject(['webServer'], (web) => {
    for (const [suffix, handler] of Object.entries(routes)) {
      const route = {
        kind: 'exact',
        path: `${ROUTE_BASE}${suffix}`,
        handler: makeHandler(handler),
      }
      web.effect(() => web.webServer.register(route), `dsh-prompt-workshop: ${suffix}`)
    }
    ctx.logger?.info?.('dsh-prompt-workshop: routes ready at %s', ROUTE_BASE)
  })
}
