// recallByCue 的 includeArchived + 旧闻降权回归测试（临时库，不碰真库）。
// 注意：store.put 会保留/强制 created（写卡路径不认传入值），造老卡必须直接写 md 文件。
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { HippocampusStore } from '../lib/store.js'
import { recallByCue } from '../lib/recall.js'

const dir = mkdtempSync(join(tmpdir(), 'recall-test-'))
const store = new HippocampusStore(dir)
store.ensure()
const now = Date.now()
const day = 86_400_000
const iso = (ms) => new Date(ms).toISOString()
const cardMd = (id, { createdDaysAgo = 10, lastHitDaysAgo = 0, weight = 1, pinned = false, body = null } = {}) => `---
kind: knowledge
source: self
tags: 记忆方向
weight: ${weight}
last_hit: ${iso(now - lastHitDaysAgo * day)}
created: ${iso(now - createdDaysAgo * day)}
title: 卡 ${id}
pinned: ${pinned}
---
${body || `记忆方向：${id} 的内容`}
`
writeFileSync(join(dir, 'notes', 'fresh-1.md'), cardMd('fresh-1'))
writeFileSync(join(dir, 'notes', 'old-1.md'), cardMd('old-1', { createdDaysAgo: 200, lastHitDaysAgo: 190, weight: 0.5 }))
writeFileSync(join(dir, 'notes', 'pin-1.md'), cardMd('pin-1', { createdDaysAgo: 200, lastHitDaysAgo: 190, weight: 0.5, pinned: true }))
mkdirSync(join(dir, 'archive'), { recursive: true })
writeFileSync(join(dir, 'archive', 'arch-1.md'), cardMd('arch-1', { createdDaysAgo: 120, lastHitDaysAgo: 50, weight: 1.2, body: '记忆方向：arch-1 的归档正文' }))

const fail = []
const assert = (ok, msg) => { if (!ok) fail.push(msg) }

// 1) 不带归档时，arch-1 不应出现
const r1 = recallByCue(store, '记忆方向', { limit: 5 })
const ids1 = (r1.items || []).map((i) => i.id)
assert(!ids1.includes('arch-1'), `默认不应召回归档卡，实际 ${ids1}`)
assert(ids1.length >= 2, `应至少召回 2 张活卡，实际 ${ids1}`)

// 2) 带 extraCards 时 arch-1 出现且标 archived
const archCard = {
  id: 'arch-1', kind: 'knowledge', source: 'self', tags: ['记忆方向'], weight: 1.2,
  last_hit: now - 50 * day, created: iso(now - 120 * day),
  body: '记忆方向：arch-1 的归档正文', title: '归档卡 arch-1', pinned: false, archived: true,
}
const r2 = recallByCue(store, '记忆方向', { limit: 5, extraCards: [archCard] })
const ids2 = (r2.items || []).map((i) => i.id)
assert(ids2.includes('arch-1'), `带 extraCards 应召回归档卡，实际 ${ids2}`)

// 3) 旧闻降权：old-1 应标 stale 且分数被压到 fresh-1 之下
const map2 = new Map((r2.items || []).map((i) => [i.id, i]))
const oldItem = map2.get('old-1')
assert(oldItem && oldItem.stale === true, `old-1 应标 stale，实际 ${JSON.stringify(oldItem && oldItem.stale)}`)
assert(oldItem && map2.has('fresh-1') && oldItem.score < map2.get('fresh-1').score, `old-1 降权后应低于 fresh-1：old=${oldItem?.score} fresh=${map2.get('fresh-1')?.score}`)
// 4) pinned 不降权
const pinItem = map2.get('pin-1')
assert(pinItem && pinItem.stale === false, `pin-1 不应 stale`)

// 5) 审计模式（includeSuperseded）不降权
const r3 = recallByCue(store, '记忆方向', { limit: 5, includeSuperseded: true })
const oldItem3 = (r3.items || []).find((i) => i.id === 'old-1')
assert(oldItem3 && oldItem3.stale === false, `审计模式 old-1 不应 stale`)

if (fail.length) { console.error('FAIL:'); for (const m of fail) console.error(' -', m); process.exitCode = 1 } else console.log('PASS recall.test 全部通过（归档召回/旧闻降权/pinned豁免/审计豁免）')
rmSync(dir, { recursive: true, force: true })
