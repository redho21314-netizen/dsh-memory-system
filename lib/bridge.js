// 区块间桥：沉沙（folds/digest）→ 忆潮（召回附带 + 注入提示）。
// 纯函数单独成模块，才能用临时数据测——桥的路径在 memory.js 里是全局单例（真库），
// 测试不该依赖真库。2026-11-29 区块间测试暴露：原来拿整句 cue 当子串匹配，
// 多词查询（'bili 代理进程'）永远命不中摘要里的 'bili'，桥等于白建。

const SPLIT_RE = /[\s，。、；：？！,.;:?!()（）\[\]【】"'「」『』…—\-_/]+/

/** 把召回时试过的那几句说法拆成可匹配的片段：整句 + 各词段（>=2 字）。
 *  拆词的代价是「代理」这种泛词会误中；收益是任何一段字面证据都能挂上折叠摘要，
 *  桥的存在意义就是「摘要里有你问的词」而不是「你问的整句原封不动出现在摘要里」。 */
export function foldCueWords(cues) {
  const words = new Set()
  for (const c of cues || []) {
    const s = String(c || '').toLowerCase().trim()
    if (!s) continue
    words.add(s)
    for (const part of s.split(SPLIT_RE)) if (part.length >= 2) words.add(part)
  }
  return [...words]
}

/** 摘要里命中任一片段即算（整句或词段）。digest 行同口径。
 *  hits: [{ id, at, summary, source }]；优先 digest（更新的在最后，倒序），再手写摘要。 */
export function matchFolds(words, digestLines, liveFolds, { limit = 3, digestCards = [] } = {}) {
  const ws = (words || []).map((w) => String(w).toLowerCase()).filter(Boolean)
  if (!ws.length) return []
  const out = []
  const seen = new Set()
  const push = (h) => {
    const key = `${h.id}|${h.summary}`
    if (seen.has(key)) return
    seen.add(key)
    out.push(h)
  }
  const hit = (text) => {
    const lower = String(text || '').toLowerCase()
    return ws.some((w) => lower.includes(w))
  }
  // digest 没有 id/at 时挂在第一行可显示的内容上；调用方传数组即可。
  for (const line of (digestLines || []).slice().reverse()) {
    if (!hit(line)) continue
    push({ id: '', at: '', summary: String(line).slice(0, 120), source: 'fold-archive.jsonl / 沉沙 digest', cards: (digestCards || []).slice(0, 5) })
    if (out.length >= limit) return out
  }
  for (const f of [...(liveFolds || [])].reverse()) {
    if (!hit(f.summary)) continue
    push({ id: f.id || '', at: f.at || '', summary: String(f.summary || '').slice(0, 120), source: 'fold-archive.jsonl', cards: Array.isArray(f.cards) ? f.cards.slice(0, 5) : [] })
    if (out.length >= limit) break
  }
  return out
}
