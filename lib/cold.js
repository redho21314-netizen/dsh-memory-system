// 冷库分块存储（2026-12-09 整体改造）。
//
// 为什么要这个：旧实现是「一个 JSONL 追加 + 整文件轮转 + 尾部窗口召回」，三个结构问题——
//   ① 折叠段每次长大都整段重写（实测 486MB 档案里 95% 是同一段的旧快照：f-83409d3f 一个段写了 872 次）；
//   ② 召回只读文件尾部 16MB，单行超 12MB 直接跳过（当前折叠段单行已 10.1MB，贴死上限）；
//   ③ 工具冷库轮转后每个文件全量 readFileSync，轮转越多召回越慢。
// 现在改成：按消息边界切 chunk（单块 ≤ chunkChars），一段增长只写新块；索引只 append，
// 重启只读索引；召回按索引倒序读块、命中即停；沉降/捞回按块移动。
//
// 布局（root = $HOME/huixiang/cold）：
//   fold/index.jsonl        每 chunk 一行：{v,kind,seg,id,at,from,msgs,chars,f,preview,archived}
//   fold/chunks/<f>         一行一个 chunk：{seg,id,at,from,msgs,chars,text}
//   tool/index.jsonl        每 chunk 一行：{v,kind,h,at,chars,f,lines,bytes,archived}
//   tool/chunks/<f>         每行一条工具记录 {h,at,msg,chars,text}
//   archive/<kind>/<f>      沉降后的块（索引行 archived:true）
//
// 索引读法：append-only，同 key 取最后一行。不原地改文件，崩了就丢最后一行索引，
// 块文件还在，下次启动能靠「块文件数 ≠ 索引行数」补账（这里先不做补账，丢一行只是少一块可召回）。

export function createCold({ fs, path, crypto, root, log = () => {}, chunkChars, chunkMsgs, toolChunkMsgs, maxChunks } = {}) {
  const FOLD_DIR = path.join(root, 'fold')
  const TOOL_DIR = path.join(root, 'tool')
  const ARCHIVE_DIR = path.join(root, 'archive')
  const FOLD_INDEX = path.join(FOLD_DIR, 'index.jsonl')
  const TOOL_INDEX = path.join(TOOL_DIR, 'index.jsonl')
  const FOLD_CHUNKS = path.join(FOLD_DIR, 'chunks')
  const TOOL_CHUNKS = path.join(TOOL_DIR, 'chunks')
  // 上限/体积/合并策略可配置（2026-12-09 主人要）：夹在安全区间内，传脏值回落到默认。
  // 块正文上限（字符）：2MB 级，JSON.parse 一次几毫秒；单条超长消息独占一块，不硬切坏内容。
  const clampInt = (v, lo, hi, d) => (Number.isSafeInteger(v) ? Math.min(hi, Math.max(lo, v)) : d)
  const CHUNK_CHARS = clampInt(chunkChars, 256 * 1024, 16 * 1024 * 1024, 2 * 1024 * 1024)
  const CHUNK_MSGS = clampInt(chunkMsgs, 50, 5000, 500)
  const TOOL_CHUNK_MSGS = clampInt(toolChunkMsgs, 20, 2000, 200)
  // 召回最多读多少块：32 块 × 2MB ≈ 64MB，设备上可接受；更老的段用 ids 精读。
  const MAX_CHUNKS = clampInt(maxChunks, 4, 256, 32)
  const h12 = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12)

  const ensure = () => {
    fs.mkdirSync(FOLD_CHUNKS, { recursive: true })
    fs.mkdirSync(TOOL_CHUNKS, { recursive: true })
  }

  // ── 索引 ──────────────────────────────────────────────────────────────
  // 内存里两本账：fold 按 f（块文件）键，tool 按 f 键；同 key 后出现的行覆盖前面。
  const foldIdx = new Map() // f -> row
  const toolIdx = new Map()
  let loaded = false

  const applyRow = (kind, row) => {
    if (!row || typeof row !== 'object' || !row.f) return
    const idx = kind === 'fold' ? foldIdx : toolIdx
    const prev = idx.get(row.f) || {}
    idx.set(row.f, { ...prev, ...row })
  }

  const loadIndex = () => {
    if (loaded) return
    loaded = true
    for (const [kind, file] of [['fold', FOLD_INDEX], ['tool', TOOL_INDEX]]) {
      let raw = ''
      try { raw = fs.readFileSync(file, 'utf8') } catch { continue }
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue
        try { applyRow(kind, JSON.parse(line)) } catch { /* 坏行跳过，别让一行坏索引拖死整库 */ }
      }
    }
  }

  const readFoldIndex = () => { loadIndex(); return [...foldIdx.values()].filter((r) => r.kind === 'fold') }
  const readToolIndex = () => { loadIndex(); return [...toolIdx.values()].filter((r) => r.kind === 'tool') }

  const writeChunk = (kind, f, content) => {
    const dir = kind === 'fold' ? FOLD_CHUNKS : TOOL_CHUNKS
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, f)
    if (fs.existsSync(file)) return false // 内容 hash 撞名 = 同内容已经落过，去重
    fs.writeFileSync(file, content)
    return true
  }

  const appendRow = (kind, row) => {
    const dir = kind === 'fold' ? FOLD_DIR : TOOL_DIR
    const file = kind === 'fold' ? FOLD_INDEX : TOOL_INDEX
    fs.mkdirSync(dir, { recursive: true })
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`)
    applyRow(kind, row)
  }

  // 正文拼装与旧格式保持一字不差：`role: body` 换行拼接。
  const joinText = (msgs) => msgs
    .map((m) => {
      const role = m?.role || '?'
      const body = typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content ?? '')
      return `${role}: ${body}`
    })
    .join('\n')

  const groupMessages = (msgs) => {
    const groups = []
    let cur = []
    let curChars = 0
    for (const m of msgs) {
      const n = typeof m?.content === 'string' ? m.content.length : JSON.stringify(m?.content ?? '').length
      if (cur.length && (curChars + n > CHUNK_CHARS || cur.length >= CHUNK_MSGS)) {
        groups.push(cur)
        cur = []
        curChars = 0
      }
      cur.push(m)
      curChars += n
    }
    if (cur.length) groups.push(cur)
    return groups
  }

  // ── 写入 ──────────────────────────────────────────────────────────────
  // 区间覆盖：冷库里已有某个块完整覆盖 [from, to) 时返回 true。
  // 用途（2026-12-09 迁移后的关键防重）：迁移块按文本行切块、运行时按消息切块，切分边界不同，
  // 内容 hash 对不上；宿主重建列表触发 rebuild 全量重写时，靠「区间已覆盖」挡住，避免 45MB 重复落盘。
  const rangeCovered = (seg, from, to) => {
    if (to <= from) return true
    for (const r of readFoldIndex()) {
      if (r.seg !== seg) continue
      const bFrom = r.from | 0
      const bEnd = bFrom + (r.msgs | 0)
      if (bFrom <= from && bEnd >= to) return true
    }
    return false
  }

  // fold：把「本次新折进来的消息」切块落盘；已归档过的不再写（水位由 compress 传）。
  // 契约：msgs 是完整消息数组，from 是已归档水位（内部 slice，不依赖调用方先切）。
  const appendFold = (fold, msgs, from) => {
    const all = Array.isArray(msgs) ? msgs : []
    const start = Math.max(0, Number(from) || 0)
    const seg = String(fold?.id || 'fold')
    if (rangeCovered(seg, start, all.length)) return []
    const fresh = all.slice(start)
    if (!fresh.length) return []
    const saved = []
    let offset = start
    for (const group of groupMessages(fresh)) {
      const text = joinText(group)
      const f = `seg-${h12(`${seg}:${offset}:${text}`)}.jsonl`
      const at = new Date().toISOString()
      const row = {
        v: 1, kind: 'fold', seg, id: seg, at,
        from: offset, msgs: group.length, chars: text.length, f,
        preview: text.replace(/\s+/g, ' ').slice(0, 80), archived: false,
      }
      if (writeChunk('fold', f, `${JSON.stringify({ seg, id: seg, at, from: offset, msgs: group.length, chars: text.length, text })}\n`)) {
        appendRow('fold', row)
        saved.push(row)
        log(`cold fold +chunk ${f} from=${offset} msgs=${group.length} chars=${text.length}`)
      }
      offset += group.length
    }
    return saved
  }

  // 迁移旧档：旧行只有拼好的 text、没有消息边界。按行切块（切点回退到换行处），
  // from/msgs 记原档水位，raw:true 标记「迁移块」（召回/精读/沉降一样可用）。
  // 注意：同一 id 的旧行若是整段快照（from 恒 0、msgs 递增），调用方应只传最全那一行，
  // 否则会写进多份重复内容；内容 hash 能去掉完全相同的块，但不同快照去不掉。
  const appendFoldRaw = ({ id, at, from, msgs, text }) => {
    const seg = String(id || 'fold')
    const body = typeof text === 'string' ? text : ''
    if (!body) return []
    const fromNum = Number(from) || 0
    const msgsNum = Number(msgs) || 0
    // 补迁移时冷库里可能已有运行时块覆盖同一区间（重启后新代码先跑过一轮），别写重复内容。
    if (msgsNum > 0 && rangeCovered(seg, fromNum, fromNum + msgsNum)) return []
    const saved = []
    let pos = 0
    let part = 0
    while (pos < body.length) {
      let end = Math.min(body.length, pos + CHUNK_CHARS)
      if (end < body.length) {
        const nl = body.lastIndexOf('\n', end)
        if (nl > pos + CHUNK_CHARS / 2) end = nl + 1
      }
      const slice = body.slice(pos, end)
      const f = `seg-${h12(`${seg}:raw:${part}:${slice}`)}.jsonl`
      const row = {
        v: 1, kind: 'fold', seg, id: seg, at: at || new Date().toISOString(),
        from: fromNum, msgs: part === 0 ? msgsNum : 0,
        chars: slice.length, f, preview: slice.replace(/\s+/g, ' ').slice(0, 80),
        archived: false, raw: true,
      }
      if (writeChunk('fold', f, `${JSON.stringify({ ...row, text: slice })}\n`)) {
        appendRow('fold', row)
        saved.push(row)
      }
      pos = end
      part += 1
    }
    return saved
  }

  // tool：每 200 条或 2MB 一块，攒批写（records 每条 {h,at,msg,chars,text}）。
  const appendTool = (records) => {
    const out = []
    if (!Array.isArray(records) || !records.length) return out
    let cur = []
    let curBytes = 0
    const flushGroup = () => {
      if (!cur.length) return
      const f = `blk-${h12(cur.map((r) => r.h).join('|'))}.jsonl`
      const at = new Date().toISOString()
      const body = cur.map((r) => JSON.stringify(r)).join('\n') + '\n'
      if (writeChunk('tool', f, body)) {
        const row = { v: 1, kind: 'tool', h: cur[0].h, at, chars: cur.reduce((n, r) => n + (r.chars | 0), 0), f, lines: cur.length, bytes: body.length, archived: false }
        appendRow('tool', row)
        out.push(row)
        log(`cold tool +block ${f} lines=${cur.length} bytes=${body.length}`)
      }
      cur = []
      curBytes = 0
    }
    for (const r of records) {
      const n = (r.text || '').length
      if (cur.length && (curBytes + n > CHUNK_CHARS || cur.length >= TOOL_CHUNK_MSGS)) flushGroup()
      cur.push(r)
      curBytes += n
    }
    flushGroup()
    return out
  }

  // ── 读取 ──────────────────────────────────────────────────────────────
  const chunkPath = (kind, row) => path.join(row.archived ? path.join(ARCHIVE_DIR, kind) : (kind === 'fold' ? FOLD_CHUNKS : TOOL_CHUNKS), row.f)

  const readChunk = (kind, row) => {
    try {
      const raw = fs.readFileSync(chunkPath(kind, row), 'utf8')
      if (kind === 'fold') return JSON.parse(raw.trim())
      return raw.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    } catch { return null }
  }

  const snippetOf = (text, pos) => {
    const s = Math.max(0, pos - 160)
    return `${s > 0 ? '…' : ''}${text.slice(s, s + 560)}${s + 560 < text.length ? '…' : ''}`
  }

  const searchFold = (words, limit, opts = {}) => {
    const ids = Array.isArray(opts.ids) && opts.ids.length ? new Set(opts.ids.map(String)) : null
    const maxChunks = Number.isSafeInteger(opts.maxChunks) ? opts.maxChunks : MAX_CHUNKS
    const rows = readFoldIndex()
      .filter((r) => !ids || ids.has(r.seg) || ids.has(r.id))
      .sort((a, b) => String(b.at).localeCompare(String(a.at)))
    const out = []
    const seenSeg = new Set()
    let read = 0
    for (const row of rows) {
      if (out.length >= limit || read >= maxChunks) break
      read += 1
      const chunk = readChunk('fold', row)
      if (!chunk || typeof chunk.text !== 'string') continue
      if (seenSeg.has(chunk.seg)) continue
      const lower = chunk.text.toLowerCase()
      if (!words.every((w) => lower.includes(w))) continue
      seenSeg.add(chunk.seg)
      const pos = lower.indexOf(words[0])
      out.push({
        kind: 'fold-original', id: chunk.id, seg: chunk.seg, at: chunk.at,
        chars: chunk.chars, archived: row.archived === true,
        snippet: snippetOf(chunk.text, pos), chunk: row.f,
      })
    }
    return out
  }

  const searchTool = (words, limit, opts = {}) => {
    const maxChunks = Number.isSafeInteger(opts.maxChunks) ? opts.maxChunks : MAX_CHUNKS
    const rows = readToolIndex()
      .sort((a, b) => String(b.at).localeCompare(String(a.at)))
    const out = []
    const seenH = new Set()
    let read = 0
    for (const row of rows) {
      if (out.length >= limit || read >= maxChunks) break
      read += 1
      const recs = readChunk('tool', row)
      if (!recs) continue
      for (const rec of recs) {
        if (out.length >= limit) break
        if (!rec || seenH.has(rec.h)) continue
        const lower = (rec.text || '').toLowerCase()
        if (!words.every((w) => lower.includes(w))) continue
        seenH.add(rec.h)
        const pos = lower.indexOf(words[0])
        out.push({
          kind: 'tool', h: rec.h, at: rec.at, chars: rec.chars,
          archived: row.archived === true, snippet: snippetOf(rec.text || '', pos), chunk: row.f,
        })
      }
    }
    return out
  }

  // 按段 id 精读全文（拼接所有块）。用于「知道段 id、要看原文」。
  const readFoldSeg = (seg) => {
    const rows = readFoldIndex().filter((r) => r.seg === seg).sort((a, b) => (a.from | 0) - (b.from | 0))
    const parts = []
    for (const row of rows) {
      const chunk = readChunk('fold', row)
      if (chunk && typeof chunk.text === 'string') parts.push(chunk.text)
    }
    return { seg, chunks: rows.length, chars: parts.reduce((n, s) => n + s.length, 0), text: parts.join('\n') }
  }

  // ── 沉降 / 捞回（块级） ─────────────────────────────────────────────────
  const moveChunk = (kind, row, toArchive) => {
    const from = chunkPath(kind, row)
    const dir = toArchive ? path.join(ARCHIVE_DIR, kind) : (kind === 'fold' ? FOLD_CHUNKS : TOOL_CHUNKS)
    fs.mkdirSync(dir, { recursive: true })
    const to = path.join(dir, row.f)
    if (!fs.existsSync(from)) return false
    fs.renameSync(from, to)
    appendRow(kind, { kind, f: row.f, archived: toArchive, at: new Date().toISOString() })
    return true
  }

  const settle = (kind, idSet) => {
    const rows = kind === 'fold'
      ? readFoldIndex().filter((r) => r.archived !== true && (idSet.has(r.seg) || idSet.has(r.id)))
      : readToolIndex().filter((r) => r.archived !== true && idSet.has(r.h))
    const moved = []
    for (const row of rows) {
      if (moveChunk(kind, row, true)) moved.push(row.f)
    }
    return { kind, moved, chunks: moved.length }
  }

  const restore = (kind, idSet) => {
    const rows = kind === 'fold'
      ? readFoldIndex().filter((r) => r.archived === true && (idSet.has(r.seg) || idSet.has(r.id)))
      : readToolIndex().filter((r) => r.archived === true && idSet.has(r.h))
    const moved = []
    for (const row of rows) {
      if (moveChunk(kind, row, false)) moved.push(row.f)
    }
    return { kind, moved, chunks: moved.length }
  }

  // 沉降候选：按 seg（fold）或 h（tool）聚合块元数据，给 compress 的评分逻辑用。
  const settleMeta = () => {
    const agg = new Map()
    for (const r of readFoldIndex()) {
      if (r.archived === true) continue
      const key = `fold:${r.seg}`
      const cur = agg.get(key) || { kind: 'fold', id: r.seg, at: r.at, chars: 0, size: 0, chunks: 0 }
      cur.chars += r.chars | 0
      cur.size += r.chars | 0
      cur.chunks += 1
      if (r.at && (!cur.at || r.at < cur.at)) cur.at = r.at
      agg.set(key, cur)
    }
    for (const r of readToolIndex()) {
      if (r.archived === true) continue
      const key = `tool:${r.h}`
      const cur = agg.get(key) || { kind: 'tool', id: r.h, at: r.at, chars: 0, size: 0, chunks: 0 }
      cur.chars += r.chars | 0
      cur.size += r.bytes | 0
      cur.chunks += 1
      if (r.at && (!cur.at || r.at < cur.at)) cur.at = r.at
      agg.set(key, cur)
    }
    return [...agg.values()]
  }

  const status = () => {
    const f = readFoldIndex()
    const t = readToolIndex()
    const sum = (rows) => rows.reduce((n, r) => n + (r.chars | 0), 0)
    return {
      fold: { chunks: f.length, archivedChunks: f.filter((r) => r.archived === true).length, chars: sum(f) },
      tool: { chunks: t.length, archivedChunks: t.filter((r) => r.archived === true).length, chars: sum(t) },
    }
  }

  // 段水位：同 seg 已归档的最大 from+msgs。压缩插件状态丢了也能从这里恢复。
  const foldWater = (seg) => {
    let w = 0
    for (const r of readFoldIndex()) {
      if (r.seg !== seg) continue
      w = Math.max(w, (r.from | 0) + (r.msgs | 0))
    }
    return w
  }

  return {
    root, FOLD_INDEX, TOOL_INDEX,
    loadIndex, appendFold, appendFoldRaw, appendTool, searchFold, searchTool, readFoldSeg,
    settle, restore, settleMeta, status, foldWater,
  }
}
