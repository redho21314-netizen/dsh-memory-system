// 鲸歌思考引擎 dream 回归（原 dream.test，2026-12-13 移入鲸歌）：dryRun 不写、真写落盘、同标签不重复归。
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { HippocampusStore } from '../lib/store.js'
import { dreamPass } from '../lib/whale-think.js'

const dir = mkdtempSync(join(tmpdir(), 'dream-test-'))
const store = new HippocampusStore(dir)
store.ensure()
const now = Date.now()
const long = `${'发生了一些足够长的内容用来做归纳测试。'.repeat(15)}`
store.put({ id: 'e1', kind: 'experience', source: 'self', tags: ['归纳主题'], weight: 1, last_hit: now, title: 'e1', body: `${long}第一件事。` })
store.put({ id: 'e2', kind: 'experience', source: 'self', tags: ['归纳主题'], weight: 1, last_hit: now, title: 'e2', body: `${long}第二件事。` })
const fail = []
const assert = (ok, msg) => { if (!ok) fail.push(msg) }
const count = () => store.all().length

const before = count()
const dry = dreamPass(store, { dryRun: true, now })
assert(dry.wrote >= 1, `dryRun 应报告会写几条：${JSON.stringify(dry)}`)
assert(count() === before, 'dryRun 不应写卡')
const real = dreamPass(store, { dryRun: false, now })
assert(real.wrote >= 1, `真写应写卡：${JSON.stringify(real)}`)
assert(count() === before + real.wrote, '真写后卡数应增加')
const ins = store.all().filter((c) => c.kind === 'insight')
assert(ins.length === real.wrote, `应有 ${real.wrote} 张归纳卡`)
assert(ins[0]?.sourceIds?.includes('e1') && ins[0]?.sourceIds?.includes('e2'), '归纳卡应带来源 id')
// 同标签再梦：不重复归
const again = dreamPass(store, { dryRun: false, now: now + 1000 })
assert(count() === before + real.wrote, '同标签再梦不应新增卡')
assert(again.skipped.length >= 1, '同标签再梦应有 skipped 理由')

if (fail.length) { console.error('FAIL:'); for (const m of fail) console.error(' -', m); process.exitCode = 1 } else console.log('PASS dream.test 全部通过（dryRun/真写/来源/防重）')
rmSync(dir, { recursive: true, force: true })
