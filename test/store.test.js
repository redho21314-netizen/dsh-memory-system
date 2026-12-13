// store.js 基础回归：卡 CRUD、created 保留、touch/复述计数、trash、原话流水。
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { HippocampusStore } from '../lib/store.js'

const dir = mkdtempSync(join(tmpdir(), 'store-test-'))
const store = new HippocampusStore(dir)
store.ensure()
const now = Date.now()
const fail = []
const assert = (ok, msg) => { if (!ok) fail.push(msg) }

// 写/读往返
const created1 = new Date(now - 5 * 86_400_000).toISOString()
store.put({ id: 'c1', kind: 'knowledge', source: 'self', tags: ['甲', '乙'], weight: 1, last_hit: now, body: '正文一', title: '卡一' })
let got = store.get('c1')
assert(got && got.title === '卡一' && got.body === '正文一', 'put/get 往返')
assert(Array.isArray(got.tags) && got.tags.length === 2, 'tags 应归一成数组')
// tags 字符串归一
store.put({ id: 'c2', kind: 'knowledge', source: 'self', tags: '单个', weight: 1, body: '正文二', title: '卡二' })
assert(Array.isArray(store.get('c2').tags), '字符串 tags 应归一成数组')
// 更新保留 created（store.put 不认传入 created，保留旧值）
const oldCreated = store.get('c1').created
store.put({ id: 'c1', body: '正文一改', created: '2001-01-01T00:00:00.000Z' })
assert(store.get('c1').created === oldCreated, '更新不应改 created')
// touch 加热 + 复述计数
const w0 = store.get('c1').weight
store.touch('c1', now, '测试')
const w1 = store.get('c1').weight
assert(w1 > w0, `touch 应加热：${w0} → ${w1}`)
const rm = store.rehearsalsMap()
assert(rm.get('c1') >= 1, 'rehearsalsMap 应记一次复述')
// remove → trash
assert(existsSync(join(dir, 'notes', 'c2.md')), 'c2 文件应在')
store.remove('c2')
assert(!existsSync(join(dir, 'notes', 'c2.md')), 'c2 文件应被移除')
assert(store.get('c2') == null, 'remove 后 get 应查不到')
// all/ids 一致
const ids = store.ids()
assert(ids.length === store.all().length, 'ids 与 all 数量一致')
assert(ids.includes('c1'), 'ids 含 c1')
// 原话流水
store.appendStream({ t: new Date(now).toISOString(), role: 'user', text: '这是一句测试原话，包含关键词蓝鲸' })
const hits = store.searchStream('蓝鲸', { limit: 5 })
assert(hits.length === 1, `searchStream 应命中：${JSON.stringify(hits)}`)

if (fail.length) { console.error('FAIL:'); for (const m of fail) console.error(' -', m); process.exitCode = 1 } else console.log('PASS store.test 全部通过（CRUD/created 保留/touch/trash/流水）')
rmSync(dir, { recursive: true, force: true })
