// 沉降（C2 · 忆潮内部冷层）：判定器 + archive 存储 + 审计。
// 原则（2026-11-29 主人定）：
//   ① 动态判定，不设绝对天数——相对库内分位 + 使用趋势；
//   ② 干跑默认，模型看清单再决定，重档人工确认；
//   ③ 只移动不删除：notes/<id>.md ⇄ archive/<id>.md，可随时捞回；
//   ④ 保护清单（pinned/owner/conflict）不自动沉，模型提议也拒执行；
//   ⑤ 依据数字全部现算，不让调用方估。
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync } from 'node:fs'
import { parseCard } from './store.js'
import { join } from 'node:path'
import { isDead } from './recall.js'
import { liveWeightOf } from './heat.js'

const ARCHIVE_SUB = 'archive'
const INDEX_FILE = 'archive-index.jsonl'

const protectedReason = (card) => {
  if (card.pinned === true) return 'pinned（主人钉住，永不沉）'
  if (card.source === 'owner') return 'source=owner（主人原话，只报告不自动沉）'
  if (card.conflict === true) return 'conflict（两说打架，人工确认）'
  return ''
}

/** 分位数（最近邻法，库小也稳定）：p 取 [0,1]。weights 需已升序。 */
function quantile(sorted, p) {
  if (!sorted.length) return 0
  const i = Math.max(0, Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1))))
  return sorted[i]
}

/**
 * 动态判定：对全库卡打分分类。
 * 返回 { candidates, protected, dead, stats }：
 *   candidates —— 建议沉降（每条带 verdict/reasons/risk/recommend）
 *   protected  —— 保护清单命中，只报告
 *   dead       —— 已死（superseded/过期），可归档清库
 *   stats      —— 库内分位基线，调用方可据此复核
 */
export function judgeCards(cards, { now = Date.now(), heat, rehearsals = new Map() } = {}) {
  const withWeight = cards.map((c) => ({ c, w: liveWeightOf(c, now, heat) }))
  const weights = withWeight.map((x) => x.w).sort((a, b) => a - b)
  const ages = cards.map((c) => now - (Date.parse(c.created) || now)).sort((a, b) => a - b)
  const wLow = quantile(weights, 0.25) // 库内后 25% 重量线
  const wMid = quantile(weights, 0.5)
  const ageHigh = quantile(ages, 0.75) // 库内前 25% 老卡线（毫秒）
  const stats = { wLow: Number(wLow.toFixed(3)), wMid: Number(wMid.toFixed(3)), ageHighDays: Number((ageHigh / 86_400_000).toFixed(1)), n: cards.length }
  // 保护分布（2026-12-09 细化）：库缩不下去时，模型一眼看到是「主人钉住的多」还是「冲突卡多」。
  // 一张卡可能同时命中多条，计数按条计、可重叠，别当去重后的数。
  const protectStats = { pinned: 0, owner: 0, conflict: 0 }
  for (const { c } of withWeight) {
    if (c.pinned === true) protectStats.pinned += 1
    if (c.source === 'owner') protectStats.owner += 1
    if (c.conflict === true) protectStats.conflict += 1
  }
  stats.protect = protectStats

  const candidates = []
  const protectedList = []
  const dead = []
  for (const { c, w } of withWeight) {
    if (isDead(c, now)) {
      // 死卡分因（2026-12-09 细化）：被接替和过期是两回事，清库时人工判断依据不同。
      const why = c.superseded_by ? `superseded_by=${c.superseded_by}` : 'valid_until 已过'
      dead.push({ id: c.id, title: c.title || firstLine(c.body), weight: Number(w.toFixed(3)), superseded_by: c.superseded_by || '', verdict: 'dead', reason: why })
      continue
    }
    const why = protectedReason(c)
    if (why) { protectedList.push({ id: c.id, title: c.title || firstLine(c.body), reason: why, weight: Number(w.toFixed(3)) }); continue }
    const age = now - (Date.parse(c.created) || now)
    const rehearseCount = Number(rehearsals.get(c.id)) || 0
    // last_hit 在盘上是毫秒数（store.put 归类），测试/手写卡可能是 ISO 串：两种都认。
    const lastHit = Number.isFinite(c.last_hit) ? c.last_hit : Date.parse(c.last_hit || '')
    const lastHitDays = Number.isFinite(lastHit) && lastHit > 0 ? Number(((now - lastHit) / 86_400_000).toFixed(1)) : null
    const noStructure = !(Array.isArray(c.links) && c.links.length) && !(Array.isArray(c.sourceIds) && c.sourceIds.length)
    const longBody = String(c.body || '').length >= 160
    const reasons = []
    let verdict = ''
    // 判定顺序：日志性 → 过老 → 无用；命中多条时都写进 reasons，verdict 取第一条。
    if (c.kind === 'experience' && w <= wLow && noStructure) {
      reasons.push(`日志性：experience、无 links/sourceIds、重量 ${w.toFixed(2)} ≤ 库内后25%线 ${stats.wLow}`)
      if (c.quote) reasons.push('有原话（信息密度高，误沉风险上升）')
      verdict = '日志性'
    } else if (w <= wLow && age >= ageHigh && rehearseCount <= 1) {
      reasons.push(`过老：重量 ${w.toFixed(2)} ≤ 库内后25%线 ${stats.wLow}，卡龄 ≥ 库内前25%线 ${stats.ageHighDays} 天，rehearse=${rehearseCount}`)
      verdict = '过老'
    } else if (w <= wLow && rehearseCount === 0 && age >= (ages.length ? ages[Math.floor(ages.length / 2)] : 0)) {
      reasons.push(`无用：重量 ${w.toFixed(2)} ≤ 库内后25%线 ${stats.wLow}，从未被召回（rehearse=0），卡龄 ≥ 库内中位`)
      verdict = '无用'
    }
    if (!verdict) continue
    // 误伤风险：知识/主人相关内容、长正文、有原话、有有效期指向未来，都抬高。
    const risk = []
    if (c.kind === 'knowledge') risk.push('知识卡（误沉代价高）')
    if (longBody) risk.push('正文较长（可能含细节）')
    if (c.quote) risk.push('带原话')
    if (c.valid_until && Date.parse(c.valid_until) > now) risk.push('有效期未到')
    // 快到期（2026-12-09 细化）：不是风险是「动作信号」——该续期或该沉，别让它静静过期。
    if (c.valid_until) {
      const until = Date.parse(c.valid_until)
      if (until > now && until - now <= 7 * 86_400_000) risk.push('有效期将到（≤7天，考虑续期或归档）')
    }
    if (c.source_type === 'owner-said') risk.push('主人亲口')
    const recommend = risk.length === 0 && w < wMid ? 'archive' : 'review'
    candidates.push({ id: c.id, title: c.title || firstLine(c.body), kind: c.kind, weight: Number(w.toFixed(3)), ageDays: Number((age / 86_400_000).toFixed(1)), lastHitDays, verdict, reasons, risk, recommend })
  }
  candidates.sort((a, b) => a.weight - b.weight || a.ageDays - b.ageDays)
  protectedList.sort((a, b) => a.weight - b.weight)
  return { candidates, protected: protectedList, dead, stats }
}

/** 取正文第一行（标题兜底），与 recall 的 firstLine 同口径的轻量版。 */
function firstLine(body) {
  const first = String(body || '').split('\n').find((l) => l.trim())
  return first ? first.trim().slice(0, 60) : ''
}

/** 校验一批待沉 id：返回 { ok: [], refused: [{id, reason}] }。模型提议也必须过这里。 */
export function validateSettle(cards, ids, now = Date.now()) {
  const byId = new Map(cards.map((c) => [c.id, c]))
  const ok = []
  const refused = []
  for (const raw of ids || []) {
    const id = String(raw || '').trim()
    const c = byId.get(id)
    if (!c) { refused.push({ id, reason: '卡不存在' }); continue }
    const why = protectedReason(c)
    if (why) { refused.push({ id, reason: why }); continue }
    ok.push(c)
  }
  return { ok, refused }
}

export function archiveDir(dataDir) { return join(dataDir, ARCHIVE_SUB) }
export function indexPath(dataDir) { return join(dataDir, INDEX_FILE) }

/** 归档：notes/<id>.md → archive/<id>.md，并写台账。返回 { moved, skipped }。 */
export function archiveCards(store, ids, meta = {}, log = () => {}) {
  store.ensure()
  const dir = archiveDir(store.dir)
  mkdirSync(dir, { recursive: true })
  const now = Date.now()
  const moved = []
  const skipped = []
  for (const raw of ids || []) {
    const id = String(raw || '').trim()
    const from = join(store.notesDir, `${id}.md`)
    if (!existsSync(from)) { skipped.push({ id, reason: 'notes/ 里没有这张卡（可能已沉过或不存在）' }); continue }
    const to = join(dir, `${id}.md`)
    try {
      // 目标已存在说明台账和磁盘不一致：不覆盖，报人工核对。
      if (existsSync(to)) { skipped.push({ id, reason: 'archive/ 已存在同名文件（台账漂移，请人工核对）' }); continue }
      renameSync(from, to)
      const entry = { op: 'archive', id, at: new Date(now).toISOString(), verdict: meta.verdict || '', reasons: meta.reasons || [], title: meta.title || '', from_notes: true }
      appendFileSync(indexPath(store.dir), `${JSON.stringify(entry)}\n`, { mode: 0o600 })
      moved.push(id)
      log({ action: 'archive', id, verdict: meta.verdict || '' })
    } catch (err) {
      skipped.push({ id, reason: `移动失败：${err?.message || err}` })
    }
  }
  return { moved, skipped }
}

/** 捞回：archive/<id>.md → notes/<id>.md。notes 已有同名文件时拒绝（不覆盖）。 */
export function restoreCards(store, ids, log = () => {}) {
  const dir = archiveDir(store.dir)
  const now = Date.now()
  const restored = []
  const skipped = []
  for (const raw of ids || []) {
    const id = String(raw || '').trim()
    const from = join(dir, `${id}.md`)
    const to = join(store.notesDir, `${id}.md`)
    if (!existsSync(from)) { skipped.push({ id, reason: 'archive/ 里没有这张卡' }); continue }
    if (existsSync(to)) { skipped.push({ id, reason: 'notes/ 已有同名卡，拒绝覆盖' }); continue }
    try {
      renameSync(from, to)
      appendFileSync(indexPath(store.dir), `${JSON.stringify({ op: 'restore', id, at: new Date(now).toISOString() })}\n`, { mode: 0o600 })
      restored.push(id)
      log({ action: 'restore', id })
    } catch (err) {
      skipped.push({ id, reason: `移动失败：${err?.message || err}` })
    }
  }
  return { restored, skipped }
}

/** 台账：归档目录里现有文件 + 台账事件合并成当前状态。 */
export function listArchived(store) {
  const dir = archiveDir(store.dir)
  let files = []
  try { files = readdirSync(dir).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3)) } catch { /* 没有归档区 */ }
  const meta = new Map()
  try {
    const lines = readFileSync(indexPath(store.dir), 'utf8').split('\n').filter(Boolean)
    for (const line of lines) {
      try {
        const e = JSON.parse(line)
        if (!e?.id) continue
        if (e.op === 'archive') meta.set(e.id, e)
        else if (e.op === 'restore') meta.delete(e.id)
      } catch { /* 坏行跳过 */ }
    }
  } catch { /* 没有台账 */ }
  return files.map((id) => ({ id, title: meta.get(id)?.title || '', at: meta.get(id)?.at || '', verdict: meta.get(id)?.verdict || '' }))
}

/** 归档区统计（双水位观测用）：文件数 + 字节数。 */
export function archiveStats(store) {
  const dir = archiveDir(store.dir)
  let files = 0
  let bytes = 0
  try {
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.md')) continue
      files += 1
      try { bytes += statSync(join(dir, f)).size } catch { /* 文件消失 */ }
    }
  } catch { /* 没有归档区 */ }
  return { files, bytes }
}

/** 读归档区卡（供 tide_recall includeArchived / 深翻用）。归档卡的 weight/last_hit 原样保留。 */
export function loadArchived(store) {
  const dir = archiveDir(store.dir)
  let files = []
  try { files = readdirSync(dir).filter((f) => f.endsWith('.md')) } catch { return [] }
  const out = []
  for (const f of files) {
    try {
      const raw = readFileSync(join(dir, f), 'utf8')
      const id = f.slice(0, -3)
      out.push({ ...parseCard(id, raw, 0), id, archived: true })
    } catch { /* 坏文件跳过 */ }
  }
  return out
}
