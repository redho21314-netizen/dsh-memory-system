// 鲸歌按量思考回归（原 autodream.test，2026-12-13 移入鲸歌）：到点只扫描记账，写卡要显式 dryRun:false。
import { mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { HippocampusStore } from '../lib/store.js'
import { maybeThink, THINK_DEFAULTS } from '../lib/whale-trigger.js'

const dir = mkdtempSync(join(tmpdir(), 'dream-test-'))
const store = new HippocampusStore(dir)
store.ensure()
const now = Date.now()
const longBody = (n) => `${'测试主题第' + n + '件事。'}${'发生了一些足够长的内容用来归纳，'.repeat(20)}`
store.put({ id: 'e1', kind: 'experience', source: 'self', tags: ['测试主题'], weight: 1, last_hit: now, body: longBody(1), title: 'e1' })
store.put({ id: 'e2', kind: 'experience', source: 'self', tags: ['测试主题'], weight: 1, last_hit: now, body: longBody(2), title: 'e2' })
// 20 行 stream 到量
const lines = []
for (let i = 0; i < 20; i++) lines.push(JSON.stringify({ t: new Date(now - (20 - i) * 1000).toISOString(), role: i % 2 ? 'assistant' : 'user', text: `第 ${i} 句测试原话内容` }))
writeFileSync(join(dir, 'stream.jsonl'), lines.join('\n') + '\n')

const fail = []
const assert = (ok, msg) => { if (!ok) fail.push(msg) }
const cardCount = () => store.all().length

assert(THINK_DEFAULTS.dryRun === true, '默认必须 dryRun=true')
const before = cardCount()
const r1 = maybeThink(store, {}, now)
assert(r1.ran === true, `到量应触发：${JSON.stringify(r1)}`)
assert(r1.wrote >= 1, `dryRun 返回「会写几条」：${JSON.stringify(r1)}`)
const st1 = store.dreamState()
assert(st1.dryRun === true, `记账应标 dryRun：${JSON.stringify(st1)}`)
assert(st1.wrote === 0, `dryRun 不应写卡：wrote=${st1.wrote}`)
assert(st1.pending >= 1, `应记 pending 候选：${JSON.stringify(st1)}`)
assert(cardCount() === before, `dryRun 卡数不应变：${before} → ${cardCount()}`)

// 没有新行：不触发（below-threshold 先于冷却）
const r2 = maybeThink(store, {}, now)
assert(r2.ran === false && r2.reason === 'below-threshold', `无新行应 below-threshold：${JSON.stringify(r2)}`)

// 显式 dryRun:false → 真写（新增 20 行 + 绕过冷却）
const extra = []
for (let i = 20; i < 40; i++) extra.push(JSON.stringify({ t: new Date(now + i * 1000).toISOString(), role: i % 2 ? 'assistant' : 'user', text: `第 ${i} 句测试原话内容` }))
appendFileSync(join(dir, 'stream.jsonl'), extra.join('\n') + '\n')
const r3 = maybeThink(store, { dryRun: false, cooldownMs: 0 }, now + 60_000)
assert(r3.ran === true, `显式写应触发：${JSON.stringify(r3)}`)
assert(store.all().length === before + (r3.wrote || 0), `显式写后卡数应增加 ${r3.wrote}：${before} → ${store.all().length}`)
const st3 = store.dreamState()
assert(st3.dryRun === false && st3.wrote >= 1, `真写记账：${JSON.stringify(st3)}`)

if (fail.length) { console.error('FAIL:'); for (const m of fail) console.error(' -', m); process.exitCode = 1 } else console.log('PASS whale-trigger.test 全部通过（默认演练/记账/无新行不跑/显式落盘）')
rmSync(dir, { recursive: true, force: true })
