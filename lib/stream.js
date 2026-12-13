// 原话流水：一句一句落盘，只增不改。
// 摘要会骗人，原话不会 —— 记不清当时怎么说的，就来这里按行号回查（借 dsh-hippocampus 0.2.40 的思路）。
import { appendFileSync, closeSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { tokenize, truncate, tokenWeight, containsToken } from './recall.js'
import { withLock } from './lock.js'

export const STREAM_FILE = 'stream.jsonl'
const MAX_CHARS = 4000 // 单条上限：整段视频转写那种不塞，只留开头
// 解析缓存上限（2026-12-09）：超过就不缓存整份解析结果，避免长年流水吃光内存。
const CACHE_MAX_BYTES = 32 * 1024 * 1024

const pathOf = (store) => join(store.dir, STREAM_FILE)

const TAIL_BYTES = 65536

function nextNo(store) {
  // 原来先写计数文件再 append：两步之间被杀 → 计数虚高、行号跳号；计数文件被截断 → 归零重号。
  // 之后改成「整读全文件数行数」：每落一句 O(n)，几千行后每条消息要读几百 KB，平方级增长（2026-11-21 B11）。
  // 现在只看尾部 64KB：最后一行里记着 n，+1 就是新行号；读不出来再退回整读兜底。
  try {
    const path = pathOf(store)
    const size = statSync(path).size
    if (size === 0) return 1
    const len = Math.min(size, TAIL_BYTES)
    const buf = Buffer.alloc(len)
    const fd = openSync(path, 'r')
    try {
      readSync(fd, buf, 0, len, size - len)
    } finally {
      closeSync(fd)
    }
    const last = buf.toString('utf8').split('\n').filter(Boolean).pop()
    const n = Number(JSON.parse(last).n)
    if (Number.isSafeInteger(n) && n > 0) return n + 1
  } catch { /* 尾部不可用就退回整读 */ }
  try {
    const all = readFileSync(pathOf(store), 'utf8')
    return all ? all.split('\n').filter(Boolean).length + 1 : 1
  } catch {
    return 1
  }
}

/** 落一行原话，返回行号（从 1 开始）。空话不落。 */
export function appendStream(store, { role = 'owner', text = '', sessionId = '', at = Date.now() } = {}) {
  const clean = String(text || '').replace(/\r/g, '').trim()
  if (!clean) return 0
  const body = clean.length > MAX_CHARS ? `${clean.slice(0, MAX_CHARS)}…(截断)` : clean
  // 「读尾部算下一个号 + 追加」必须是一个原子动作：几个进程同时写时，各自读到的最后一个号一样，
  // 落盘就会重号（2026-11-21 #29 实测 8 进程 200 行只用了 88 个号，tide_evidence 按号回查会指错行）。
  return withLock(pathOf(store), () => {
    const n = nextNo(store)
    const line = JSON.stringify({ n, at: new Date(at).toISOString(), role, sid: String(sessionId || ''), text: body })
    // 上一次写到一半被杀，文件尾会留半行；直接拼上去会把新旧两条粘成一整行不可解析的垃圾，
    // tide_evidence 按行回查就永远找不到那两句（2026-11-21 三合一复核 B2 / 千问 R1）。先补一个换行再写。
    const path = pathOf(store)
    appendFileSync(path, `${tailMissingNewline(path) ? '\n' : ''}${line}\n`, { mode: 0o600 })
    return n
  })

function tailMissingNewline(path) {
  try {
    const size = statSync(path).size
    if (size <= 0) return false
    const buf = Buffer.alloc(1)
    const fd = openSync(path, 'r')
    try {
      readSync(fd, buf, 0, 1, size - 1)
    } finally {
      closeSync(fd)
    }
    return buf[0] !== 0x0a
  } catch {
    return false
  }
}
}

export function streamLines(store) {
  try {
    return readFileSync(pathOf(store), 'utf8').split('\n').filter(Boolean)
  } catch {
    return []
  }
}

// 解析缓存（2026-12-09）：searchStream / streamLeads / occasionDays 原来每次把整份流水
// readFileSync 再逐行 JSON.parse 一遍；流水只增不改，按 (size, mtimeMs) 缓存解析结果即可。
// 追加后 size 必变（mtime 也可能不变，同毫秒两条），缓存自然失效；文件超过上限就不缓存。
const rowCache = new WeakMap()
export function loadRows(store) {
  const path = pathOf(store)
  let st
  try {
    st = statSync(path)
  } catch {
    return []
  }
  if (st.size === 0) return []
  const key = `${st.size}:${st.mtimeMs}`
  const cached = rowCache.get(store)
  if (st.size <= CACHE_MAX_BYTES && cached && cached.key === key) return cached.rows
  const rows = []
  try {
    for (const raw of readFileSync(path, 'utf8').split('\n')) {
      if (!raw) continue
      try {
        rows.push(JSON.parse(raw))
      } catch {
        // 半行/坏行跳过：流水尾部可能正被追加，下一轮 size 变了会重读
      }
    }
  } catch {
    return []
  }
  if (st.size <= CACHE_MAX_BYTES) rowCache.set(store, { key, rows })
  return rows
}

/** 读文件头部的一段（够取首行即可）：判流水首行身份用，不再整读全文件。 */
function firstRawLine(path) {
  try {
    const size = statSync(path).size
    if (size === 0) return ''
    const len = Math.min(size, 65536)
    const buf = Buffer.alloc(len)
    const fd = openSync(path, 'r')
    try {
      readSync(fd, buf, 0, len, 0)
    } finally {
      closeSync(fd)
    }
    const text = buf.toString('utf8')
    const nl = text.indexOf('\n')
    return nl < 0 ? text : text.slice(0, nl)
  } catch {
    return ''
  }
}

/** 数行不 parse（2026-12-09）：原来 streamSize 整读 split 一遍，做梦/状态/HC 每轮都全读。 */
export function streamSize(store) {
  try {
    const path = pathOf(store)
    const size = statSync(path).size
    if (size === 0) return 0
    const buf = Buffer.alloc(1024 * 1024)
    const fd = openSync(path, 'r')
    let newlines = 0
    let lastByte = -1
    try {
      for (;;) {
        const n = readSync(fd, buf, 0, buf.length, null)
        if (n <= 0) break
        for (let i = 0; i < n; i += 1) if (buf[i] === 10) newlines += 1
        lastByte = buf[n - 1]
      }
    } finally {
      closeSync(fd)
    }
    return newlines + (lastByte === 10 ? 0 : 1)
  } catch {
    return 0
  }
}

/** 第一行的落盘时间（毫秒）。判「流水被删/重建」用：正常追加时第一行永远是最早那句。 */
export function streamFirstAt(store) {
  const line = firstRawLine(pathOf(store))
  if (!line) return 0
  try {
    const at = Date.parse(JSON.parse(line).at || '')
    return Number.isFinite(at) ? at : 0
  } catch {
    return 0
  }
}

/** 首行身份（首行原文的短摘要）。判「流水被删/重建」用：只比「第一行还是不是原来那一行」，
 *  不看时钟先后 —— 同毫秒重建、或首行时间戳落在未来，都不会让水位判错（2026-11-21 千问第二轮 N1/B6R/N2）。 */
export function streamFirstKey(store) {
  const line = firstRawLine(pathOf(store))
  if (!line) return ''
  return createHash('sha1').update(line).digest('hex').slice(0, 16)
}

/** 会话过滤（2026-12-09）：宿主落盘的 sid 带 `session-` 前缀，面板/工具里常年用裸 id——
 *  裸 id 前几位命中也算，别让「按会话回查」因为一个前缀永远查不到。 */
function sidMatches(actual, want) {
  const s = String(actual || '')
  if (!s) return false
  if (s.startsWith(want)) return true
  return s.startsWith('session-') && s.slice(8).startsWith(want)
}

/** 按线索回查原话；命中按「词重合度 + 越新越靠前」排。
 *  过滤（2026-12-09）：since/until（毫秒，0=不限）、role（owner/self）、sid 前缀。
 *  maxLines>0 时只看最后 N 行（大文件回查提速）；默认全量，语义不变。 */
export function searchStream(store, cue, opts = {}) {
  const limit = opts.limit ?? 3
  const q = tokenize(cue)
  if (q.size === 0) return []
  const since = Number(opts.since) > 0 ? Number(opts.since) : 0
  const until = Number(opts.until) > 0 ? Number(opts.until) : 0
  const role = opts.role === 'owner' || opts.role === 'self' ? opts.role : ''
  const sid = String(opts.sid || '')
  let rows = loadRows(store)
  if (Number(opts.maxLines) > 0) rows = rows.slice(-Math.max(1, Math.trunc(Number(opts.maxLines))))
  const hits = []
  for (const line of rows) {
    const at = Date.parse(line.at || '') || 0
    if (since && at < since) continue
    if (until && at > until) continue
    if (role && line.role !== role) continue
    if (sid && !sidMatches(line.sid, sid)) continue
    const bag = tokenize(String(line.text || ''))
    let overlap = 0
    for (const t of q) if (bag.has(t)) overlap += 1
    if (overlap === 0) continue
    hits.push({
      no: line.n,
      at: line.at,
      role: line.role,
      score: Number((overlap / q.size).toFixed(2)),
      excerpt: truncate(String(line.text || ''), 180),
    })
  }
  hits.sort((a, b) => b.score - a.score || b.no - a.no)
  return hits.slice(0, limit)
}

/** 按时间窗列原话（2026-12-09）：cue 为空时用——「上周三到底说了什么」直接按日期翻。
 *  返回新的在前（时间倒序）；过滤字段同 searchStream。 */
export function listStreamWindow(store, opts = {}) {
  const limit = Math.min(10, Math.max(1, Number(opts.limit) || 3))
  const since = Number(opts.since) > 0 ? Number(opts.since) : 0
  const until = Number(opts.until) > 0 ? Number(opts.until) : 0
  const role = opts.role === 'owner' || opts.role === 'self' ? opts.role : ''
  const sid = String(opts.sid || '')
  const hits = []
  for (const line of loadRows(store)) {
    const at = Date.parse(line.at || '') || 0
    if (since && at < since) continue
    if (until && at > until) continue
    if (role && line.role !== role) continue
    if (sid && !sidMatches(line.sid, sid)) continue
    hits.push({
      no: line.n,
      at: line.at,
      role: line.role,
      excerpt: truncate(String(line.text || ''), 300),
    })
  }
  hits.sort((a, b) => b.at.localeCompare(a.at) || b.no - a.no)
  return hits.slice(0, limit)
}

/** 本地日期（UTC+8 的 23:30 与次日 00:30 不该算同一天；2026-11-14 复核指出只切 UTC 会少计场合）。 */
export function localDay(at) {
  try {
    return new Date(at).toLocaleDateString('en-CA')
  } catch {
    return String(at || '').slice(0, 10)
  }
}

/** 某件事在原话里出现过几个「不同日子」（2026-11-14 写卡门槛用）。
 *  判据：卡里的实词（两字以上）同一行里至少命中 minHit 个；到处都有的词（df > maxDf）先剔掉，
 *  免得「今天」「一次」把任何一句话都凑成「又碰到一次」（复核实测：逐字重复才数得出、同义复述数成 0）。
 *  收的是「同义复述也能凑够」这一侧：只要两个实词撞上就算碰到过。 */
export function occasionDays(store, text, { minHit = 2, maxDf = 0.3, maxTokens = 12 } = {}) {
  const tokens = [...new Set([...tokenize(text)].filter((t) => tokenWeight(t) >= 0.8))].slice(0, maxTokens)
  if (tokens.length === 0) return { days: [], tokens: [] }
  const lines = loadRows(store)
  if (lines.length === 0) return { days: [], tokens }
  const df = new Map(tokens.map((t) => [t, 0]))
  const rows = []
  for (const line of lines) {
    const s = String(line.text || '').toLowerCase()
    const hit = tokens.filter((t) => containsToken(s, t))
    for (const t of hit) df.set(t, df.get(t) + 1)
    rows.push({ at: line.at, hit })
  }
  // 小库（<20 行）不做 df 过滤，否则新环境永远凑不齐。
  const kept = lines.length >= 20 ? tokens.filter((t) => df.get(t) / lines.length <= maxDf) : tokens
  // 只剩一个实词时不算「见过多次」：单 token 太容易撞上（复核实测「测试门槛甲」就因为「测试」两字在多天出现而误放行）。
  // 降级成临时卡是保守方向——卡还在，30 天后还在就给长期。
  if (kept.length < minHit) return { days: [], tokens: kept }
  const need = minHit
  const days = new Set()
  for (const { at, hit } of rows) {
    if (hit.filter((t) => kept.includes(t)).length < need) continue
    days.add(localDay(at))
  }
  return { days: [...days], tokens: kept, need }
}

/** 兜底用的「原话线索」：用实词在流水里找，命中过半才算（2026-11-14 复核后从 searchStream 挪出来——
 *  那个函数会把单字也算进分母，'南极 企鹅 绒鸭' 这种词明明同时在，却永远够不到 0.5）。
 *  门槛是「至少撞上一个罕见词」：线索本来就是低置信的，宁可给一句带 case 的原话，也别因为另一个词不在就全丢。 */
export function streamLeads(store, cue, { limit = 3, minHit = 1, maxDf = 0.15 } = {}) {
  const tokens = [...new Set([...tokenize(cue)].filter((t) => tokenWeight(t) >= 0.8))].slice(0, 10)
  if (tokens.length === 0) return []
  const lines = loadRows(store)
  if (lines.length === 0) return []
  const df = new Map(tokens.map((t) => [t, 0]))
  const rows = []
  for (const line of lines) {
    const s = String(line.text || '').toLowerCase()
    const hit = tokens.filter((t) => containsToken(s, t))
    for (const t of hit) df.set(t, df.get(t) + 1)
    rows.push({ line, hit })
  }
  const kept = lines.length >= 20 ? tokens.filter((t) => (df.get(t) || 0) / lines.length <= maxDf) : tokens
  if (kept.length === 0) return []
  const need = Math.min(minHit, kept.length)
  const hits = []
  for (const { line, hit } of rows) {
    const matched = hit.filter((t) => kept.includes(t))
    if (matched.length < need) continue
    hits.push({
      from: 'stream',
      lowConfidence: true,
      no: line.n,
      at: line.at,
      role: line.role,
      score: Number((matched.length / kept.length).toFixed(2)),
      matched,
      excerpt: truncate(line.text, 180),
    })
  }
  hits.sort((a, b) => b.score - a.score || b.no - a.no)
  return hits.slice(0, limit)
}