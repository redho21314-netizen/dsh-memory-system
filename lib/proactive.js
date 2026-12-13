// 主动联想（2026-12-09）：拿本会话第一句用户原话当线索，库里有对得上、
// 又没被本轮注入（热卡/便签/目录）端上来的卡，就提 1–2 张「你可能想找」。
//
// 为什么锚「第一句」不锚「最近一句」：注入块在系统提示里，随最近一句每轮变会废掉
// 整段前缀缓存；首句整个会话不变，联想块跟着稳定，只在确实命中时出现。
// 抽成独立模块是为了能单测（2026-12-09）。
import { recallByCue } from './recall.js'
import { loadRows } from './stream.js'

const CUE_SKIP = /^(【系统注入|【会话折叠|【还热的记忆|【记忆目录)/
const CUE_MIN_LEN = 4

/** 首句缓存：sid -> 首句原文（stream 只增不改，首句永不变）。 */
export function createFirstUserCache() {
  return new Map()
}

/** 本会话第一条用户原话（跳过宿主注入的假「用户发言」）。找不到就是空串。 */
export function firstOwnerOfSid(store, sid, cache = createFirstUserCache()) {
  if (!sid) return ''
  if (cache.has(sid)) return cache.get(sid)
  let text = ''
  try {
    for (const line of loadRows(store)) {
      if (line.sid !== sid || line.role !== 'owner' || !line.text) continue
      const t = String(line.text)
      // 宿主会把自己的注入当 user/message 落进来；那种「首句」拿来做线索全是噪声。
      if (CUE_SKIP.test(t)) continue
      text = t
      break
    }
  } catch { text = '' }
  cache.set(sid, text)
  return text
}

/**
 * 算一条联想提示。返回 { text, ids }：没命中就是 { text: '', ids: [] }。
 * shownIds 是本轮已端上去的卡 id（热卡/便签/目录），这些不再重复提。
 */
export function proactiveHint(store, sid, shownIds = new Set(), opts = {}) {
  try {
    const cache = opts.cache
    const cue = firstOwnerOfSid(store, sid, cache)
    if (!cue || cue.length < CUE_MIN_LEN) return { text: '', ids: [] }
    // 首句太泛（你好/在吗）时 recallByCue 自己会弃权，不用在这另造词表。
    const r = recallByCue(store, cue, { limit: opts.limit ?? 6 })
    if (r.status !== 'matched' || !r.items?.length) return { text: '', ids: [] }
    const picked = r.items.filter((it) => !shownIds.has(it.id)).slice(0, opts.max ?? 2)
    if (!picked.length) return { text: '', ids: [] }
    const trim = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n)}…` : t }
    const lines = picked.map((c) => `- ${String(c.id).slice(-4)}· ${trim(c.title || c.body, 50)}`)
    return {
      text: `【本鲸猜你可能想找】线索来自你最早的这句：「${trim(cue, 40)}」\n${lines.join('\n')}\n（只是联想；要看全文用 tide_recall(ids)。）`,
      ids: picked.map((c) => c.id),
    }
  } catch {
    return { text: '', ids: [] }
  }
}
