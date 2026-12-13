// lib/settle.js 的独立回归测试：不碰真库，临时目录造卡跑全流程。
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { HippocampusStore } from '../lib/store.js'
import { judgeCards, validateSettle, archiveCards, restoreCards, listArchived, archiveStats } from '../lib/settle.js'

const dir = mkdtempSync(join(tmpdir(), 'settle-test-'))
const store = new HippocampusStore(dir)
store.ensure()
const now = Date.now()
const day = 86_400_000

function card(id, over) {
  return { id, kind: 'experience', source: 'self', tags: ['t'], weight: 1, last_hit: now - 30 * day, created: new Date(now - 60 * day).toISOString(), body: `正文 ${id}`, title: `卡 ${id}`, ...over }
}
const cards = [
  card('log-1', {}), // 日志性候选
  card('log-2', {}),
  card('dead-1', { superseded_by: 'x', weight: 0.1 }),
  card('pin-1', { pinned: true, weight: 2.5 }),
  card('owner-1', { source: 'owner', weight: 2 }),
  card('conf-1', { conflict: true, weight: 1.5 }),
  card('know-1', { kind: 'knowledge', weight: 2.4, body: 'x'.repeat(200) }),
  card('hot-1', { weight: 4.8, last_hit: now - 1000 }),
]
const hist = new Map([['log-1', 0], ['log-2', 0], ['hot-1', 5], ['know-1', 2], ['dead-1', 1]])
const judged = judgeCards(cards, { now, rehearsals: hist })
const fail = []
const assert = (ok, msg) => { if (!ok) fail.push(msg) }

assert(judged.stats.n === 8, `stats.n=8 实际 ${judged.stats.n}`)
assert(judged.dead.some((d) => d.id === 'dead-1'), 'dead-1 应进 dead')
assert(judged.protected.some((p) => p.id === 'pin-1'), 'pin-1 应进 protected')
assert(judged.protected.some((p) => p.id === 'owner-1'), 'owner-1 应进 protected')
assert(judged.protected.some((p) => p.id === 'conf-1'), 'conf-1 应进 protected')
assert(judged.candidates.some((c) => c.id === 'log-1'), 'log-1 应是候选')
assert(judged.candidates.some((c) => c.id === 'log-2'), 'log-2 应是候选')
assert(!judged.candidates.some((c) => c.id === 'pin-1' || c.id === 'owner-1' || c.id === 'conf-1'), '保护卡不能进候选')
assert(!judged.candidates.some((c) => c.id === 'hot-1'), 'hot-1 不能进候选')
assert(judged.candidates.every((c) => Array.isArray(c.reasons) && c.reasons.length > 0 && typeof c.recommend === 'string'), '候选必须带 reasons/recommend')

// 2026-12-09 细化：dead 带死因、stats.protect 保护分布、候选带 lastHitDays、快到期进 risk。
{
  const t2 = Date.now()
  const localDayStr = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` }
  const cards2 = [
    card('exp-2', { weight: 0.1, created: new Date(t2 - 90 * day).toISOString(), valid_until: localDayStr(t2 - day) }),
    card('sup-2', { weight: 0.1, created: new Date(t2 - 90 * day).toISOString(), superseded_by: 'newer' }),
    card('low-2', { weight: 0.05, created: new Date(t2 - 90 * day).toISOString(), last_hit: t2 - 60 * day, valid_until: localDayStr(t2 + 3 * day) }),
    card('pin-2', { pinned: true, kind: 'knowledge', source: 'owner', conflict: true, weight: 2, created: new Date(t2).toISOString() }),
    card('hi-2', { kind: 'knowledge', weight: 5, created: new Date(t2).toISOString(), last_hit: t2 }),
  ]
  const j2 = judgeCards(cards2, { now: t2 })
  const dExp = j2.dead.find((d) => d.id === 'exp-2')
  const dSup = j2.dead.find((d) => d.id === 'sup-2')
  assert(dExp && dExp.reason === 'valid_until 已过', `exp-2 dead.reason 应为 valid_until 已过，实际 ${dExp && dExp.reason}`)
  assert(dSup && dSup.reason === 'superseded_by=newer', `sup-2 dead.reason 应为 superseded_by=newer，实际 ${dSup && dSup.reason}`)
  assert(j2.stats.protect.pinned === 1 && j2.stats.protect.owner === 1 && j2.stats.protect.conflict === 1, `stats.protect 分布不对：${JSON.stringify(j2.stats.protect)}`)
  const low = j2.candidates.find((c) => c.id === 'low-2')
  assert(low && low.lastHitDays === 60, `low-2 lastHitDays 应为 60，实际 ${low && low.lastHitDays}`)
  assert(low && low.risk.includes('有效期将到（≤7天，考虑续期或归档）'), `low-2 risk 应含快到期提示，实际 ${JSON.stringify(low && low.risk)}`)
}

// 校验器：保护卡拒执行
const v = validateSettle(cards, ['log-1', 'pin-1', 'owner-1', 'conf-1', 'nope'], now)
assert(v.ok.length === 1 && v.ok[0].id === 'log-1', `validateSettle ok 应只有 log-1，实际 ${v.ok.map((c) => c.id)}`)
assert(v.refused.length === 4, `refused 应有 4 条，实际 ${v.refused.length}`)

// 归档往返
for (const c of cards) store.put(c)
const ops = []
const arch = archiveCards(store, ['log-1'], { verdict: '日志性', reasons: ['测试'], title: '卡 log-1' }, (e) => ops.push(e))
assert(arch.moved.length === 1 && arch.moved[0] === 'log-1', `archive moved=${JSON.stringify(arch.moved)}`)
assert(!existsSync(join(store.notesDir, 'log-1.md')), 'notes/log-1.md 应消失')
assert(existsSync(join(dir, 'archive', 'log-1.md')), 'archive/log-1.md 应存在')
assert(ops.some((e) => e.action === 'archive' && e.id === 'log-1'), '审计应记录 archive')
const listed = listArchived(store)
assert(listed.some((e) => e.id === 'log-1' && e.verdict === '日志性'), `listArchived=${JSON.stringify(listed)}`)
const st = archiveStats(store)
assert(st.files === 1 && st.bytes > 0, `archiveStats=${JSON.stringify(st)}`)
// 二次归档：notes 没有 → skipped
const again = archiveCards(store, ['log-1'], {}, () => {})
assert(again.skipped.length === 1, '二次归档应 skipped')
// 捞回
const back = restoreCards(store, ['log-1'], (e) => ops.push(e))
assert(back.restored.length === 1, `restore=${JSON.stringify(back)}`)
assert(existsSync(join(store.notesDir, 'log-1.md')), 'notes/log-1.md 应回来')
assert(listArchived(store).length === 0, '捞回后 archive 列表应为空')
// 捞回不覆盖：archive 有文件、notes 又有同名卡时拒
const arch2 = archiveCards(store, ['log-2'], {}, () => {})
assert(arch2.moved.length === 1, 'log-2 应归档成功')
store.put(card('log-2', { weight: 1 })) // 模拟同名卡回到 notes
const rd = restoreCards(store, ['log-2'])
assert(rd.skipped.length === 1 && rd.skipped[0].reason.includes('拒绝覆盖'), `覆盖保护=${JSON.stringify(rd)}`)
store.remove('log-2') // 清掉假卡，让 dst 空出来
const rd2 = restoreCards(store, ['log-2'])
assert(rd2.restored.length === 1, `再捞回应成功：${JSON.stringify(rd2)}`)

const indexLines = readFileSync(join(dir, 'archive-index.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse)
assert(indexLines.some((e) => e.op === 'archive' && e.id === 'log-1'), '台账应有 archive 事件')
assert(indexLines.some((e) => e.op === 'restore' && e.id === 'log-1'), '台账应有 restore 事件')

if (fail.length) {
  console.error(`FAIL ${fail.length} 项：`)
  for (const m of fail) console.error(' -', m)
  process.exitCode = 1
} else {
  console.log('PASS settle.test 全部通过（判定/保护/校验/归档/捞回/台账 6 组断言）')
}
rmSync(dir, { recursive: true, force: true })
