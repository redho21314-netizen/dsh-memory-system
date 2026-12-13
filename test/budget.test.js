// 沉沙（compress.js）动态预算的独立回归测试：不碰活引擎状态。
// 隔离手段：临时 DSH_HOME（压缩状态/冷库全落在里面）+ 每用例重置 fetch mock。
// 预算公式（v8）：budgetChars = 窗口 × targetRatio × 实测字符/token − 实测整包开销；
// 固定 budgetChars>0 时直接覆盖；受保护尾部 = clamp(min(基数, 预算×份额), 8K, 预算×0.8)。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const HOME = mkdtempSync(join(tmpdir(), 'budget-test-'))
process.env.DSH_HOME = HOME
const STATE = join(HOME, 'dsh-go', 'slim-state.json')
const { apply } = await import('../compress.js')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let apiCalls = []
const baseFetch = async (input, init) => {
  apiCalls.push({ url: typeof input === 'string' ? input : String(input?.url), init })
  return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
}

function resetState(obj) {
  rmSync(STATE, { force: true })
  if (obj) {
    mkdirSync(join(HOME, 'dsh-go'), { recursive: true })
    writeFileSync(STATE, JSON.stringify({ v: 8, ...obj }))
  }
}

function mount(fetchImpl = baseFetch, config = {}) {
  globalThis.fetch = fetchImpl
  globalThis.__contextSlimBaseFetch = undefined
  const tools = {}
  const ctx = {
    tools: { register: (d) => { tools[d.name] = d; return () => {} } },
    effect: (f) => f(),
    inject: (deps, cb) => { if (Array.isArray(deps) && deps.includes('systemPrompt')) cb({ effect: (f) => f(), systemPrompt: { context: () => ({ dispose() {} }) } }) },
  }
  apply(ctx, config)
  return tools
}

// 独立实现的正文长度（与插件 msgChars 同语义，但独立写，避免用被测代码验证被测代码）
function msgLen(m) {
  const c = m?.content
  if (typeof c === 'string') return c.length
  if (!Array.isArray(c)) return 0
  let n = 0
  for (const b of c) {
    if (typeof b?.text === 'string') n += b.text.length
    else if (typeof b?.content === 'string') n += b.content.length
    else if (Array.isArray(b?.content)) for (const it of b.content) if (typeof it?.text === 'string') n += it.text.length
    else if (b?.type === 'tool_use') n += JSON.stringify(b.input ?? {}).length + String(b.name || '').length
  }
  return n
}
const bodyLen = (msgs) => msgs.reduce((a, m) => a + msgLen(m), 0)
const makeInit = (messages) => ({ method: 'POST', body: JSON.stringify({ model: 'test', messages }) })
async function send(messages) {
  const init = makeInit(messages)
  const before = init.body.length
  await globalThis.fetch('http://127.0.0.1/v1/messages', init)
  const parsed = JSON.parse(init.body)
  return { before, after: init.body, outBody: parsed.messages || [] }
}

test('默认预算与参数夹取', async () => {
  resetState()
  const tools = mount()
  let st = await tools.sed_status.execute({})
  assert.equal(st.mode, 'budget-first')
  assert.equal(st.budgetChars, 817888) // 1048576 × .2 × 3.9
  assert.equal(st.protectChars, 30000)
  assert.equal(st.protectBase, 30000)
  assert.equal(st.tailShare, 0.6)
  assert.equal(st.targetRatio, 0.2)
  assert.equal(st.charsPerToken, 3.9)
  assert.equal(st.maxToolChars, 400)
  assert.equal(st.budgetUsedPercent, null)
  assert.equal(st.suggest.建议, '等下一轮拿到实测用量再判断')

  st = await tools.sed_compress.execute({ targetRatio: 0.1 })
  assert.equal(st.budgetChars, 408942)
  st = await tools.sed_compress.execute({ targetRatio: 0.9 })
  assert.equal(st.budgetChars, 3680500)
  st = await tools.sed_compress.execute({ targetRatio: 0.05 })
  assert.equal(st.budgetChars, 204469)
  st = await tools.sed_compress.execute({ targetRatio: 0.01 })
  assert.equal(st.targetRatio, 0.05) // 下限夹取
  assert.equal(st.budgetChars, 204469)
  st = await tools.sed_compress.execute({ targetRatio: 'abc' })
  assert.equal(st.targetRatio, 0.05) // 非法输入保持原值

  st = await tools.sed_compress.execute({ targetRatio: 0.2, budgetChars: 120000 })
  assert.equal(st.budgetChars, 120000)
  assert.equal(st.protectChars, 30000)

  st = await tools.sed_compress.execute({ protectChars: 50000, tailShare: 0.9 })
  assert.equal(st.protectChars, 50000)

  st = await tools.sed_compress.execute({ budgetChars: 30000 })
  assert.equal(st.protectChars, 24000) // min(50000, 27000) 再受预算 80% 上限

  st = await tools.sed_compress.execute({ budgetChars: 5000 })
  assert.equal(st.protectChars, 4000) // 下限 8K 与上限 4K 冲突时取上限

  st = await tools.sed_compress.execute({ budgetChars: -5 })
  assert.equal(st.budgetChars, 817888) // 0 = 回自动
  assert.equal(st.protectChars, 50000)

  st = await tools.sed_compress.execute({ protectChars: 100 })
  assert.equal(st.protectBase, 2000) // 基数下限
  assert.equal(st.protectChars, 8000) // 生效下限

  st = await tools.sed_compress.execute({ tailShare: 0.01 })
  assert.equal(st.tailShare, 0.1)
  st = await tools.sed_compress.execute({ tailShare: 5 })
  assert.equal(st.tailShare, 0.9)

  st = await tools.sed_compress.execute({ maxChars: 10 })
  assert.equal(st.maxToolChars, 80)
  st = await tools.sed_compress.execute({ maxChars: 99999 })
  assert.equal(st.maxToolChars, 8000)

  st = await tools.sed_compress.execute({})
  assert.equal(`${st.targetRatio}/${st.tailShare}/${st.maxToolChars}`, '0.2/0.9/8000')
})

test('窗口大小和实测换算比驱动自动预算', async () => {
  resetState({ contextWindowTokens: 200000, budgetChars: 0, targetRatio: 0.2 })
  let tools = mount()
  let st = await tools.sed_status.execute({})
  assert.equal(st.budgetChars, 156000) // 200K × .2 × 3.9
  st = await tools.sed_compress.execute({ targetRatio: 0.1 })
  assert.equal(st.budgetChars, 78000)
  st = await tools.sed_compress.execute({ targetRatio: 0.2, budgetChars: 120000 })
  assert.equal(st.budgetChars, 120000) // 固定预算覆盖窗口自动

  resetState({ contextWindowTokens: 100000, charsPerToken: 5, budgetChars: 0, targetRatio: 0.2 })
  tools = mount()
  st = await tools.sed_status.execute({})
  assert.equal(st.budgetChars, 100000) // 100K × .2 × 5
  assert.equal(st.charsPerToken, 5)

  resetState({ contextWindowTokens: 50000, budgetChars: 0, targetRatio: 0.2 })
  tools = mount()
  st = await tools.sed_status.execute({})
  assert.equal(st.budgetChars, 78000) // 窗口被夹到 100K 下限
})

test('参数落盘与重载读回', async () => {
  await sleep(2300) // 等前面用例的 saveState 去抖落定，避免覆盖本用例预置文件
  resetState()
  let tools = mount()
  await tools.sed_compress.execute({ targetRatio: 0.35, protectChars: 45000, maxChars: 777 })
  await sleep(2600)
  const saved = JSON.parse(readFileSync(STATE, 'utf8'))
  assert.equal(saved.v, 8)
  assert.equal(saved.targetRatio, 0.35)
  assert.equal(saved.protectChars, 45000)
  assert.equal(saved.maxChars, 777)
  tools = mount() // 模拟进程重载：重新走状态加载
  const st = await tools.sed_status.execute({})
  assert.equal(st.targetRatio, 0.35)
  assert.equal(st.protectBase, 45000)
  assert.equal(st.maxToolChars, 777)
  assert.equal(st.budgetChars, 1431303) // 1048576 × .35 × 3.9
})

test('固定预算下压旧工具结果，尾部当前轮保留', async () => {
  resetState()
  const tools = mount()
  await tools.sed_compress.execute({ budgetChars: 100000 })
  const big = 'x'.repeat(50000)
  const messages = []
  for (let i = 0; i < 10; i++) {
    messages.push({ role: 'user', content: [{ type: 'text', text: `请求 ${i}` }] })
    messages.push({ role: 'assistant', content: [{ type: 'tool_use', name: 'bash', input: { cmd: `echo ${i}` } }] })
    messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: [{ type: 'text', text: big }] }] })
  }
  const srcLen = bodyLen(messages)
  assert.ok(srcLen > 100000)
  apiCalls = []
  const { before, after, outBody } = await send(messages)
  const outLen = bodyLen(outBody)
  assert.ok(after.length < before)
  assert.ok(outLen <= 100000)
  const stubs = (JSON.stringify(JSON.parse(after)).match(/\[旧工具结果已省略/g) || []).length
  assert.ok(stubs >= 8 && stubs <= 9, `压到 90% 目标即停，实际占位 ${stubs} 条`)
  const lastTool = [...outBody].reverse().find((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result'))
  const lastText = lastTool?.content?.find((b) => b.type === 'tool_result')?.content?.[0]?.text || ''
  assert.equal(lastText.length, 50000) // 预算已达标，尾部不再无谓压缩
  const st = await tools.sed_status.execute({})
  assert.equal(st.trimmedBlocks, stubs)
  assert.equal(st.bodyChars, outLen)
  assert.equal(st.budgetChars, 100000)
  assert.equal(apiCalls.length, 1)
  assert.ok(st.suggest.建议.length > 0)
})

test('超预算时把最老对话折成摘要占位', async () => {
  resetState()
  const tools = mount()
  await tools.sed_compress.execute({ budgetChars: 50000 })
  const big = '历'.repeat(20000)
  const messages = []
  for (let i = 0; i < 10; i++) {
    messages.push({ role: 'user', content: [{ type: 'text', text: big }] })
    messages.push({ role: 'assistant', content: [{ type: 'text', text: `收到 ${i}` }] })
  }
  messages.push({ role: 'user', content: [{ type: 'text', text: '当前问题' }] })
  assert.ok(bodyLen(messages) > 50000)
  const { outBody } = await send(messages)
  const head = outBody[0]?.content?.[0]?.text || ''
  assert.ok(head.startsWith('【系统注入 · 会话折叠摘要'), head.slice(0, 20))
  assert.ok(bodyLen(outBody) <= 52500)
  assert.equal(outBody[outBody.length - 1]?.content?.[0]?.text, '当前问题') // 本轮请求不能被折掉
  const st = await tools.sed_status.execute({})
  assert.ok(st.droppedMessages > 0)
  assert.equal(st.budgetChars, 50000)
})

test('小窗口自动预算会真的压缩并报账', async () => {
  resetState({ contextWindowTokens: 100000, budgetChars: 0, targetRatio: 0.2 })
  const tools = mount()
  const st0 = await tools.sed_status.execute({})
  assert.equal(st0.budgetChars, 78000)
  const big = 'x'.repeat(40000)
  const messages = []
  for (let i = 0; i < 5; i++) {
    messages.push({ role: 'user', content: [{ type: 'text', text: `q${i}` }] })
    messages.push({ role: 'assistant', content: [{ type: 'tool_use', name: 'bash', input: { cmd: `echo ${i}` } }] })
    messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: [{ type: 'text', text: big }] }] })
  }
  const { outBody } = await send(messages)
  const outLen = bodyLen(outBody)
  const st = await tools.sed_status.execute({})
  assert.ok(outLen <= 78000)
  // 首轮没有 overhead 记录，先扣掉本包实测开销；之后报账预算 = 78000 − 实测开销
  assert.ok(st.overheadChars > 0)
  assert.equal(st.budgetChars, 78000 - st.overheadChars)
  assert.equal(st.bodyChars, outLen)
  assert.ok(st.budgetUsedPercent <= 100)
})

test('SSE usage 校准字符/token 比，预算随实测值重算', async () => {
  resetState()
  const sse = [
    'event: message_start',
    'data: {"type":"message_start","message":{"usage":{"input_tokens":30,"cache_read_input_tokens":1070,"output_tokens":0}}}',
    '',
    'event: message_delta',
    'data: {"type":"message_delta","usage":{"output_tokens":10}}',
    '',
    '',
  ].join('\n')
  const sseFetch = async () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  const tools = mount(sseFetch)
  assert.equal((await tools.sed_status.execute({})).charsPerToken, 3.9)

  const messages = [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(4000) }] }]
  const init = makeInit(messages)
  const sentChars = init.body.length
  const res = await globalThis.fetch('http://127.0.0.1/v1/messages', init)
  assert.equal(res.status, 200)
  await sleep(300) // 等旁路 usage 嗅探读完 tee 出来的流

  const st = await tools.sed_status.execute({})
  assert.equal(st.tokens.cacheRead, 1070)
  assert.equal(st.tokens.prompt, 30)
  assert.equal(st.tokens.completion, 10)
  assert.equal(st.tokens.sentChars, sentChars)
  const totalPrompt = 30 + 1070 // 缓存命中也要计入整包 prompt，否则比例会被放大约 40 倍
  const expectedCpt = Math.min(6, Math.max(2, Math.round((sentChars / totalPrompt) * 100) / 100))
  assert.equal(st.charsPerToken, expectedCpt)
  assert.notEqual(st.charsPerToken, 3.9)
  const expectedBudget = Math.max(50000, Math.trunc(Math.trunc(1048576 * 0.2) * st.charsPerToken) - st.overheadChars)
  assert.equal(st.budgetChars, expectedBudget)
  assert.notEqual(st.budgetChars, 817888)
})
