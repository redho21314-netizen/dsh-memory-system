// 鲸歌自学习回归（2026-12-13）：use 证据、污染候选、冲突清单，只读不动库。
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { HippocampusStore } from '../lib/store.js'
import { learnReport } from '../lib/whale-learn.js'

const dir = mkdtempSync(join(tmpdir(), 'whale-learn-test-'))
const store = new HippocampusStore(dir)
store.ensure()
const now = Date.now()
const DAY = 86_400_000
// 10 天后再看这批「现在」写的卡：created 都超过窗口 7 天。
const later = now + 10 * DAY

store.put({ id: 'u1', kind: 'knowledge', source: 'owner', tags: ['使用'], weight: 1, last_hit: now, title: '被用过两次', body: '这张卡真的被用过。' })
store.put({ id: 'u2', kind: 'knowledge', source: 'self', tags: ['使用'], weight: 1, last_hit: now, title: '写后没人碰', body: '这张卡写进库后没有人召回它。' })
store.put({ id: 'p1', kind: 'knowledge', source: 'owner', tags: ['使用'], weight: 1, last_hit: now, title: '钉住卡', body: '钉住的卡不参与污染判定。', pinned: true })
store.put({ id: 'c1', kind: 'knowledge', source: 'owner', tags: ['打架'], weight: 1, last_hit: now, title: '冲突卡', body: '跟别的说法打架的卡。', conflict: true })
store.put({ id: 'i1', kind: 'insight', source: 'self', tags: ['归纳'], weight: 0.8, last_hit: now, title: '归纳卡', body: '归纳卡不参与污染判定。' })

// trace.jsonl：1 条 inject + 2 条 use（都是 u1）。
const at = new Date(now).toISOString()
appendFileSync(join(dir, 'trace.jsonl'), [
  JSON.stringify({ at, ev: 'inject', sid: 's1', ids: ['u1'] }),
  JSON.stringify({ at, ev: 'use', sid: 's1', id: 'u1', how: 'recall' }),
  JSON.stringify({ at, ev: 'use', sid: 's1', id: 'u1', how: 'text' }),
].join('\n') + '\n')

const fail = []
const assert = (ok, msg) => { if (!ok) fail.push(msg) }
const cardsBefore = store.all().length
const r = learnReport(store, { now: later, windowDays: 7 })

assert(r.ok === true, '应返回 ok')
assert(r.sample.useLines === 2, `use 行数应为 2：${JSON.stringify(r.sample)}`)
assert(r.sample.injectLines === 1, `inject 行数应为 1：${JSON.stringify(r.sample)}`)
const used = r.used.find((u) => u.id === 'u1')
assert(used && used.count === 2, `u1 应被记 2 次：${JSON.stringify(r.used)}`)
assert(r.neverUsed.some((u) => u.id === 'u2'), `u2 应在污染候选里：${JSON.stringify(r.neverUsed.map((x) => x.id))}`)
assert(!r.neverUsed.some((u) => u.id === 'u1'), '被用过的 u1 不应进污染候选')
assert(!r.neverUsed.some((u) => u.id === 'p1'), '钉住卡不应进污染候选')
assert(!r.neverUsed.some((u) => u.id === 'c1'), '冲突卡不应进污染候选')
assert(!r.neverUsed.some((u) => u.id === 'i1'), '归纳卡不应进污染候选')
assert(r.conflicts.some((c) => c.id === 'c1'), `冲突清单应含 c1：${JSON.stringify(r.conflicts)}`)
assert(store.all().length === cardsBefore, '自学习报告只读，不应动库')

if (fail.length) { console.error('FAIL:'); for (const m of fail) console.error(' -', m); process.exitCode = 1 } else console.log('PASS whale-learn.test 全部通过（use 证据/污染候选/冲突清单/只读）')
rmSync(dir, { recursive: true, force: true })
