// heat.js 基础回归：衰减、封顶、pinned、地板、分档、expiryMs。
import { liveWeightOf, decayedWeight, rehearse, tierOf, rankCards, expiryMs, isFloored, DEFAULT_HEAT } from '../lib/heat.js'

const now = new Date(2026, 10, 29, 12, 0, 0).getTime()
const day = 86_400_000
const fail = []
const assert = (ok, msg) => { if (!ok) fail.push(msg) }
const near = (a, b, tol = 0.02) => Math.abs(a - b) <= tol

// 21 天掉一半
assert(near(liveWeightOf({ weight: 1, last_hit: now - 21 * day }, now), 0.5), '21 天应衰减到约 0.5')
// 封顶：只在 rehearse 增长时封顶（原始重量 4.5 是存储层不该出现的值）
const grown = rehearse(3.8, now, now)
assert(grown.weight === 4, `rehearse 应封顶 4，实际 ${grown.weight}`)
// pinned 不看时间
assert(liveWeightOf({ weight: 1, pinned: true, last_hit: now - 400 * day }, now) === 4, 'pinned 应固定 4')
// 地板：原始重量 3.2 的卡再久也不低于 0.5
assert(liveWeightOf({ weight: 3.2, last_hit: now - 400 * day }, now) === 0.5, '底线级卡衰减地板 0.5')
assert(!isFloored({ weight: 3.1 }), '3.1 不算底线级')
assert(isFloored({ weight: 3.2 }), '3.2 算底线级')
// 分档
assert(tierOf(0.6, now, now) === 'hot', '0.6 应 hot')
assert(tierOf(0.2, now, now) === 'warm', '0.2 应 warm')
assert(tierOf(0.1, now, now) === 'cold', '0.1 应 cold')
assert(tierOf(1, now - 200 * day, now) === 'cold', '200 天没想起应 cold')
// rehearse：衰减到此刻 + 0.6，封顶
const r = rehearse(1, now - 21 * day, now)
assert(near(r.weight, 1.1), `rehearse 应 0.5+0.6=1.1，实际 ${r.weight.toFixed(2)}`)
assert(r.lastHit === now, 'rehearse 应更新 lastHit')
// expiryMs：纯日期按本地当天 23:59:59.999
const t = expiryMs('2026-11-30')
assert(new Date(t).getDate() === 30 && new Date(t).getHours() === 23, '纯日期应到当天 23:59')
assert(expiryMs('2026-02-30') === 0, '不存在的日期应返回 0')
assert(expiryMs('') === 0, '空应 0')
// rankCards 稳定排序：同分按 id
const ranked = rankCards([
  { id: 'b', weight: 1, last_hit: now },
  { id: 'a', weight: 1, last_hit: now },
], now)
assert(ranked[0].id === 'a' && ranked[1].id === 'b', '同分应按 id 稳定排序')
assert(ranked[0].live_weight > 0.99, 'rankCards 应带 live_weight')

if (fail.length) { console.error('FAIL:'); for (const m of fail) console.error(' -', m); process.exitCode = 1 } else console.log('PASS heat.test 全部通过（衰减/封顶/pinned/地板/分档/expiry/稳定排序）')
