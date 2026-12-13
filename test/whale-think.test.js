// 鲸歌思考轮回归（2026-12-13 移入鲸歌）：dream 演练 + 跨主题联想 + 矛盾哨兵 + 热点未探索 + 思考日志。
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { HippocampusStore } from '../lib/store.js'
import { thinkPass, thinkReport } from '../lib/whale-think.js'

const dir = mkdtempSync(join(tmpdir(), 'whale-think-test-'))
const store = new HippocampusStore(dir)
store.ensure()
const now = Date.now()
const long = (s) => `${s}${'这是一段足够长的正文，用来让归纳的体积闸放行，别让测试被掐在“原文太薄”上面。'.repeat(4)}`

// 两张同标签、长正文：可归纳 + 共享标签 → 跨主题联想。
store.put({ id: 't1', kind: 'experience', source: 'owner', tags: ['分号', '代码风格'], weight: 1, last_hit: now, title: '不要分号', body: long('主人说过写代码不要用分号。') })
store.put({ id: 't2', kind: 'experience', source: 'owner', tags: ['分号', '代码风格'], weight: 1, last_hit: now, title: '又删了分号', body: long('主人又删了一次分号，强调代码风格要无分号。') })
// 两组短正文：dream 会因体积闸跳过，标签仍是「热点未探索」。
store.put({ id: 'd1', kind: 'experience', source: 'self', tags: ['部署'], weight: 1, last_hit: now, title: '部署一件小事', body: '很短。' })
store.put({ id: 'd2', kind: 'experience', source: 'self', tags: ['部署'], weight: 1, last_hit: now, title: '部署另一件事', body: '也很短。' })
// 两张冲突卡：矛盾哨兵要成对报出来。
store.put({ id: 'c1', kind: 'knowledge', source: 'owner', tags: ['主题色'], weight: 1, last_hit: now, title: '喜欢蓝色', body: '主人说他喜欢蓝色。', conflict: true })
store.put({ id: 'c2', kind: 'knowledge', source: 'owner', tags: ['主题色'], weight: 1, last_hit: now, title: '改成紫色', body: '主人后来又说主题色想换成紫色。', conflict: true })

const fail = []
const assert = (ok, msg) => { if (!ok) fail.push(msg) }
const hasPair = (pairs, a, b) => pairs.some((p) => (p.a === a && p.b === b) || (p.a === b && p.b === a))

const before = store.all().length
const logPath = join(dir, 'think-log.jsonl')
const r = thinkPass(store, { dryRun: true, now, lookbackDays: 14, logPath, trigger: 'test' })
assert(r.wrote >= 1, `dryRun 应报告可建卡组：${JSON.stringify({ wrote: r.wrote, skipped: r.skipped })}`)
assert(store.all().length === before, 'dryRun 不应写卡')
assert(hasPair(r.associations, 't1', 't2'), `联想应包含 t1/t2：${JSON.stringify(r.associations)}`)
assert(hasPair(r.conflictPairs, 'c1', 'c2'), `矛盾哨兵应包含 c1/c2：${JSON.stringify(r.conflictPairs)}`)
assert(r.hotUnexplored.some((h) => h.tag === '部署' && h.count === 2), `热点应含 部署x2：${JSON.stringify(r.hotUnexplored)}`)
const logLines = readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean)
assert(logLines.length === 1, '思考日志应写 1 行')
const logged = JSON.parse(logLines[0])
assert(logged.trigger === 'test' && logged.dryRun === true && Number.isInteger(logged.wrote), `日志字段不对：${logLines[0]}`)
assert(logged.associations === r.associations.length, '日志里的联想数应与返回一致')

// thinkReport 单独调用：结构稳定、只读不改库。
const rep = thinkReport(store, { now, lookbackDays: 14 })
assert(Array.isArray(rep.associations) && Array.isArray(rep.conflictPairs) && Array.isArray(rep.hotUnexplored), 'thinkReport 结构应稳定')
assert(store.all().length === before, 'thinkReport 不应动库')

if (fail.length) { console.error('FAIL:'); for (const m of fail) console.error(' -', m); process.exitCode = 1 } else console.log('PASS whale-think.test 全部通过（演练/联想/矛盾/热点/日志只读）')
rmSync(dir, { recursive: true, force: true })
