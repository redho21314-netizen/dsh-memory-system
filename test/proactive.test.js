// lib/proactive.js 的独立回归测试：首句线索 + 排除已注入卡 + 宿主注入噪声过滤。
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { HippocampusStore } from '../lib/store.js'
import { createFirstUserCache, firstOwnerOfSid, proactiveHint } from '../lib/proactive.js'

const dir = mkdtempSync(join(tmpdir(), 'proactive-test-'))
const store = new HippocampusStore(dir)
store.ensure()
const now = Date.now()
const day = 86_400_000
const fail = []
const assert = (ok, msg) => { if (!ok) fail.push(msg) }

const put = (id, over) => store.put({
  id, kind: 'knowledge', source: 'self', tags: ['迁移'], weight: 1.6,
  created: new Date(now - 3 * day).toISOString(), last_hit: now,
  body: `正文 ${id}`, title: `卡 ${id}`, ...over,
})
put('mig-1', { title: '迁移脚本跑法：scripts/migrate-cold.mjs 一次迁入', body: '旧单文件档案按块迁进宿主机，幂等可重复跑。' })
put('mig-2', { title: '迁移后旧档移到 huixiang/old/ 目录', body: '迁完把旧单文件档案移进 old/，不删。' })
put('unrelated', { title: '游戏平衡：速度与道具', body: '跟迁移无关的一条。', tags: ['游戏'] })

// stream：宿主注入行不算「用户第一句」；真正的第一句是第三个 owner
store.appendStream({ role: 'owner', text: '【系统注入】折叠摘要……', sessionId: 'sess-a' })
store.appendStream({ role: 'self', text: '好，我在。', sessionId: 'sess-a' })
store.appendStream({ role: 'owner', text: '帮我看下迁移脚本怎么跑', sessionId: 'sess-a' })
store.appendStream({ role: 'owner', text: '再问一句别的', sessionId: 'sess-a' })

const cache = createFirstUserCache()
const first = firstOwnerOfSid(store, 'sess-a', cache)
assert(first === '帮我看下迁移脚本怎么跑', `首句应跳过系统注入行，实际「${first}」`)
assert(cache.get('sess-a') === first, '首句应进缓存')
assert(firstOwnerOfSid(store, 'sess-missing', createFirstUserCache()) === '', '不存在的会话返回空')

const h = proactiveHint(store, 'sess-a', new Set(), { cache })
assert(h.text.includes('【本鲸猜你可能想找】'), '应有联想标题')
assert(h.text.includes('帮我看下迁移脚本怎么跑'), '线索原句应带出')
assert(h.ids.includes('mig-1') && h.ids.includes('mig-2'), `联想命中迁移卡，实际 ${h.ids}`)
assert(!h.ids.includes('unrelated'), '无关卡不进联想')

// 已端上来的卡不再提醒
const shown = new Set(['mig-1', 'mig-2', 'unrelated'])
const h2 = proactiveHint(store, 'sess-a', shown, { cache })
assert(h2.text === '' && h2.ids.length === 0, '全部已注入时不出联想')

// 泛首句（只有「你好」）不出联想
store.appendStream({ role: 'owner', text: '你好', sessionId: 'sess-b' })
const h3 = proactiveHint(store, 'sess-b', new Set(), { cache: createFirstUserCache() })
assert(h3.text === '' && h3.ids.length === 0, `泛首句不出联想，实际「${h3.text}」`)

// 首句点名一个库里没有的东西：召回弃权，联想也不硬凑
store.appendStream({ role: 'owner', text: '南极绒鸭迁徙路线图', sessionId: 'sess-c' })
const h4 = proactiveHint(store, 'sess-c', new Set(), { cache: createFirstUserCache() })
assert(h4.text === '' && h4.ids.length === 0, `库里没有的对象不硬凑，实际「${h4.text}」`)

if (fail.length) {
  console.error(`FAIL ${fail.length} 项：`)
  for (const m of fail) console.error(' -', m)
  process.exitCode = 1
} else {
  console.log('PASS proactive.test 全部通过（首句/缓存/排除已注入/泛句/弃权 5 组断言）')
}
rmSync(dir, { recursive: true, force: true })
