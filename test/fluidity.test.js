// 流动性回归：热→冷→归档→召回归热→捞回，整条记忆流动链。
// 这一组测的是「时间维度」：静态功能（CRUD/召回）已有别的组覆盖，这里只走状态流转。
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { HippocampusStore } from '../lib/store.js'
import { recallByCue } from '../lib/recall.js'
import { judgeCards, archiveCards, restoreCards, loadArchived } from '../lib/settle.js'
import { tierOfCard, liveWeightOf } from '../lib/heat.js'

const dir = mkdtempSync(join(tmpdir(), 'fluid-test-'))
const store = new HippocampusStore(dir)
store.ensure()
const now = Date.now()
const day = 86_400_000
const cardMd = (id, { createdDaysAgo, lastHitDaysAgo, weight = 1 }) => `---
kind: experience
source: self
tags: 流动测试
weight: ${weight}
last_hit: ${new Date(now - lastHitDaysAgo * day).toISOString()}
created: ${new Date(now - createdDaysAgo * day).toISOString()}
title: 卡 ${id}
pinned: false
---
流动测试：${id} 的内容，关键词是这个主题。
`
writeFileSync(join(dir, 'notes', 'A.md'), cardMd('A', { createdDaysAgo: 200, lastHitDaysAgo: 200, weight: 1 }))
writeFileSync(join(dir, 'notes', 'B.md'), cardMd('B', { createdDaysAgo: 1, lastHitDaysAgo: 0, weight: 1 }))

const fail = []
const assert = (ok, msg) => { if (!ok) fail.push(msg) }

// ① 热→冷：200 天没想起的卡应该冷
const A = () => store.get('A') || loadArchived(store).find((c) => c.id === 'A')
assert(tierOfCard(store.get('A'), now) === 'cold', `A 应 cold，实际 ${tierOfCard(store.get('A'), now)}`)
assert(tierOfCard(store.get('B'), now) === 'hot', 'B 应 hot')

// ② 冷卡进沉降候选
const judged = judgeCards([store.get('A'), store.get('B')], { now, rehearsals: new Map() })
assert(judged.candidates.some((c) => c.id === 'A'), `A 应是候选：${JSON.stringify(judged.candidates.map((c) => c.id))}`)
assert(!judged.candidates.some((c) => c.id === 'B'), 'B 不应是候选')

// ③ 归档：A 离开活跃库
const arch = archiveCards(store, ['A'], { verdict: '流动测试', reasons: ['测试'] }, () => {})
assert(arch.moved.includes('A'), `archive 应移动 A：${JSON.stringify(arch)}`)
assert(!existsSync(join(dir, 'notes', 'A.md')), '归档后 notes/A.md 应消失')
assert(loadArchived(store).some((c) => c.id === 'A'), '归档区应有 A')

// ④ 召回归档卡（带 includeArchived）
const r = recallByCue(store, '流动测试', { limit: 5, now, extraCards: loadArchived(store) })
assert((r.items || []).some((i) => i.id === 'A'), `带归档应召回 A：${JSON.stringify((r.items || []).map((i) => i.id))}`)

// ⑤ 关键流动：归档卡被想起时也要加热（写回 archive 文件）
const wBefore = liveWeightOf(A(), now)
const touched = store.touch('A', now, '回流测试')
assert(touched, '归档卡 touch 应返回卡片，不能静默失败')
const wAfter = liveWeightOf(A(), now)
assert(wAfter > wBefore + 0.3, `归档卡 touch 后活重量应回升：${wBefore.toFixed(3)} → ${wAfter.toFixed(3)}`)
assert(Math.abs(Number(A().last_hit) - now) < 60_000, '归档卡 last_hit 应更新到 now')

// ⑥ 捞回：回 notes，带着加热后的重量
const back = restoreCards(store, ['A'], () => {})
assert(back.restored.includes('A'), `restore 应捞回 A：${JSON.stringify(back)}`)
assert(existsSync(join(dir, 'notes', 'A.md')), '捞回后 notes/A.md 应回来')
const revived = store.get('A')
assert(liveWeightOf(revived, now) > 0.5, `捞回后应带热重量：${liveWeightOf(revived, now).toFixed(2)}`)
assert(tierOfCard(revived, now) === 'hot', `捞回后应 hot，实际 ${tierOfCard(revived, now)}`)

if (fail.length) { console.error('FAIL:'); for (const m of fail) console.error(' -', m); process.exitCode = 1 } else console.log('PASS fluidity.test 全部通过（热→冷→归档→召回归热→捞回回热）')
rmSync(dir, { recursive: true, force: true })
