// 鲸歌·自学习（2026-12-13）：把「记忆被用没用」变成可读的证据，只读不写卡。
//
// 三个问题：
//   ① 哪些卡真的被用上了（trace 里 ev=use 的强证据：模型召回后拿它回答了）；
//   ② 哪些卡写进库后一直没人碰（污染候选：占着注入/检索位置，但没产生过价值）；
//   ③ 哪些说法在打架（conflict 卡，只标不删，并排放着）。
// 数据来源只有 trace.jsonl（只增）和卡库本身，不调模型、不改任何卡。
import { isDead } from './recall.js'
import { tailLines } from './tail.js'

const DAY = 86_400_000

/**
 * 自学习报告。store 可以是忆潮的 HippocampusStore（读 trace.jsonl）或鲸歌的 WhaleStore（读不到 trace 时报空）。
 * 返回结构稳定：ok/sample/stats/used/neverUsed/conflicts/note。
 */
export function learnReport(store, opts = {}) {
  const now = opts.now ?? Date.now()
  const windowDays = Math.min(90, Math.max(1, Math.trunc(Number(opts.windowDays) || 7)))
  const traceWindow = Math.min(20_000, Math.max(200, Math.trunc(Number(opts.traceLines) || 5000)))
  const path = store?.tracePath
  const lines = path ? tailLines(path, traceWindow) : []
  const uses = []
  let injects = 0
  let since = ''
  for (const line of lines) {
    let e
    try { e = JSON.parse(line) } catch { continue }
    if (!since && e?.at) since = String(e.at)
    if (e?.ev === 'use' && e.id) uses.push(e)
    else if (e?.ev === 'inject') injects += 1
  }
  const useCount = new Map()
  const lastUse = new Map()
  for (const u of uses) {
    useCount.set(u.id, (useCount.get(u.id) || 0) + 1)
    const t = Date.parse(u.at)
    if (Number.isFinite(t) && (!lastUse.get(u.id) || t > lastUse.get(u.id))) lastUse.set(u.id, t)
  }

  const cards = store.all().filter((c) => !isDead(c, now))
  const byId = new Map(cards.map((c) => [c.id, c]))
  const used = [...useCount.entries()]
    .map(([id, count]) => {
      const c = byId.get(id)
      if (!c) return null
      return { id, title: c.title || '', count, last: lastUse.get(id) ? new Date(lastUse.get(id)).toISOString() : '', tags: c.tags || [] }
    })
    .filter(Boolean)
    .sort((a, b) => b.count - a.count)
    .slice(0, 12)

  // 污染候选：写进库 ≥ windowDays 天、非钉住/非冲突/非归纳，trace 里一次 use 都没有。
  // 归纳卡不算：它本来只做「压薄」不负责被直接召回。
  const neverUsed = cards
    .filter((c) => {
      if (c.pinned || c.conflict || c.kind === 'insight' || !c.created) return false
      const t = Date.parse(c.created)
      if (!Number.isFinite(t) || now - t < windowDays * DAY) return false
      return !useCount.has(c.id)
    })
    .sort((a, b) => Date.parse(a.created) - Date.parse(b.created))
    .slice(0, 15)
    .map((c) => ({
      id: c.id,
      title: c.title || '',
      daysOld: Math.floor((now - Date.parse(c.created)) / DAY),
      tags: c.tags || [],
      hint: '从没被 use 过：查一下是不是写得太碎、太泛，或者根本不该进长期库。',
    }))

  const conflicts = cards
    .filter((c) => c.conflict)
    .slice(0, 12)
    .map((c) => ({ id: c.id, title: c.title || '', tags: c.tags || [] }))

  const newCards = cards.filter((c) => c.created && Number.isFinite(Date.parse(c.created)) && now - Date.parse(c.created) < windowDays * DAY).length
  return {
    ok: true,
    windowDays,
    sample: { traceLines: lines.length, useLines: uses.length, injectLines: injects, since },
    stats: { cards: cards.length, uses: uses.length, newCards },
    used,
    neverUsed,
    conflicts,
    note: lines.length === 0
      ? 'trace.jsonl 读不到（鲸歌自己没这份账，接上忆潮的 store 才有）；这份报告要挂忆潮数据域。'
      : `样本是 trace 尾部 ${lines.length} 行（use ${uses.length} 条）；更早的流水按需要再查。`,
  }
}
