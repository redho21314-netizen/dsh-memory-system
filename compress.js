// 沉沙（sediment）— 会话的「话」与「物」，和忆潮的「人」配对。并入记忆系统插件 dsh-memory-system（与 memory.js 平行），由入口 apply 调用。
//
// 三层记忆里的中间两层由它管：
//   ① 工具结果：受保护区外的旧输出换成一行占位，原文进冷库（tool-archive.jsonl），sed_recall 可按线索找回；
//   ② 整段对话：超预算时把受保护区外最老的消息折成摘要，原文进折叠档案（fold-archive.jsonl），
//      台账进 folds.jsonl（忆潮会读它，每轮把折叠目录注入系统提示）。
// 2026-11-25 起改成预算模式：不用模型喊「压」，每轮请求都按预算闸门自动处理；
// 沉沙的 sed_fold 仍可手动把一段好摘要顶到最前，sed_compress 只用来调预算参数，sed_status 报账。
// 系统自带压缩关掉后，这个插件就是会话不爆的唯一出口。
// 报账数字有真有估：token 数从 provider 的 SSE usage 事件顺手截下来（只读拷贝，不改响应），
// 字符数是本地量的。不额外发请求、不调模型。
//
// 预算闸门（v6）：每轮 = 旧工具结果占位 → 若仍超预算，从「受保护尾部」之外的最老一段起
// 折成摘要 → 整个请求体含 JSON 开销仍超，就继续挤尾部下界（仍然不越过最后一条 user，
// 不拆 tool_use/tool_result 对）。预算已扣掉正文外开销（系统提示、工具定义、骨架、转义），
// 所以守住的就是整包占比。

// 内部模块：由忆潮主插件（./index.js）的 apply 调用，不再作为独立 Cordis 插件入口。

// 冷库分块存储（2026-12-09 整体改造）：fold/tool 冷库从「单文件追加+整文件轮转」换成
// 「按消息边界切 chunk + append-only 索引」，召回全档可查、不再受 16MB 尾窗/12MB 单行限制。
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createCold } from './lib/cold.js'

const TEXT = (schema) => ({ schema, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 1) }] })

const HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const STATE_PATH = `${HOME}/dsh-go/slim-state.json`
const HX = `${HOME}/huixiang`
const TOOL_ARCHIVE = `${HX}/tool-archive.jsonl`
const FOLD_ARCHIVE = `${HX}/fold-archive.jsonl`
const FOLDS = `${HX}/folds.jsonl`
const NOTES_DIR = `${HX}/notes`
// 2026-12-09 冷库分块改造后，旧「单文件追加 + 整文件轮转」退役：分块本身有界（单块 ≤2MB），
// 不再需要 MAX_FILE / MAX_FOLD_FILE 轮转阈值。旧单文件只读兼容，迁移脚本转完移走。
// 冷库流动性：沉降到 archive/ 的冷档仍可 recall（命中自动加热），可 restore 回活跃库
const ARCHIVE_DIR = `${HX}/archive`
const SLIM_HEAT = `${HX}/slim-heat.json`
const LOG_PATH = '/tmp/context-slim.log'
const TTL_MS = 7 * 24 * 3600 * 1000

const DEFAULTS = {
  // 预算模式：目标占用 = 窗口 × targetRatio。1M 窗口 × 0.2 ≈ 21 万 token。
  contextWindowTokens: 1_048_576,
  targetRatio: 0.2,
  // 首轮还没拿到 usage 时用的估算；拿到后自动用实测值替换。
  charsPerToken: 3.9,
  // 受保护尾部：最近这么多字符的对话原样保留，窗口再挤也不动。
  protectChars: 30_000,
  // 预算分给尾部窗口的份额；其余留给折叠摘要与非消息开销。
  tailShare: 0.6,
  // >0 = 硬字符预算（不看窗口），0 = 按窗口 × targetRatio 自动算。
  budgetChars: 0,
  maxToolChars: 400,
  // 滚动摘要：每次切点推进，把新折掉的消息压成一行（role：首 N 字）追加到摘要尾部。
  // 模型只写一次摘要覆盖不了后续几天折掉的东西（旧摘要用到过期就是短记忆的根），
  // 所以摘要必须自己滚。条数 × 每行字数 ≤ 约 2.5K 字符，进上下文可控。
  digestLimit: 24,
  digestLineChars: 96,
}

const STUB = (n) => `[旧工具结果已省略 · 原${n}字符 · sed_recall 可找回]`

// 字符/比例类参数要保小数，clamp 走 trunc 只适合条数、字符数。
const clampFloat = (v, lo, hi, fallback) => {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  return Math.min(hi, Math.max(lo, n))
}
const clamp = (v, lo, hi, fallback) => {
  const n = Math.trunc(Number(v))
  if (!Number.isFinite(n)) return fallback
  return Math.min(hi, Math.max(lo, n))
}

const fmt = (n) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 1_000 ? `${(n / 1_000).toFixed(0)}K` : String(n))

function msgChars(m) {
  if (!m) return 0
  if (typeof m.content === 'string') return m.content.length
  if (Array.isArray(m.content)) {
    let n = 0
    for (const b of m.content) {
      if (typeof b?.text === 'string') n += b.text.length
      else if (typeof b?.content === 'string') n += b.content.length
      else if (Array.isArray(b?.content)) for (const it of b.content) if (typeof it?.text === 'string') n += it.text.length
      else if (b?.type === 'tool_use') n += JSON.stringify(b.input ?? {}).length + (typeof b.name === 'string' ? b.name.length : 0)
    }
    return n
  }
  return 0
}

function hasToolResult(m) {
  return Boolean(m && Array.isArray(m.content) && m.content.some((b) => b && b.type === 'tool_result'))
}

// 消息正文总字符数（不含 JSON 骨架与转义）。
function bodyChars(messages) {
  let n = 0
  for (const m of messages) n += msgChars(m)
  return n
}

// 从后往前圈受保护尾部：最近 keep 字符原样保留（放不下一条也算，保证不是空窗口）；
// 最后一个 user 消息之后的内容必须全在窗口里，否则工具结果压缩会动到当前轮次。
// 切点不能落在 tool_result 消息上：它的 tool_use 若被切掉，孤儿 tool_result 会被 API 拒。
function tailStart(messages, keep) {
  let start = messages.length
  let acc = 0
  while (start > 0) {
    const n = msgChars(messages[start - 1])
    if (acc + n > keep) break
    acc += n
    start -= 1
  }
  let lastUser = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') { lastUser = i; break }
  }
  if (lastUser >= 0 && start > lastUser) start = lastUser
  while (start > 0 && messages[start] && hasToolResult(messages[start])) start -= 1
  return { start, kept: acc }
}

// 从 from 起找安全切点：至少吃 min 条，然后不能落在 tool_result 上。
function safeCut(messages, from, min) {
  let end = Math.min(messages.length, from + Math.max(1, min))
  while (end < messages.length && hasToolResult(messages[end])) end += 1
  return end
}

function jsonBlocks(block, maxChars, onHit) {
  if (typeof block.content === 'string') {
    if (block.content.length > maxChars) onHit(block.content, block, 'content')
    return
  }
  if (Array.isArray(block.content)) {
    for (const item of block.content) {
      if (item && typeof item.text === 'string' && item.text.length > maxChars) onHit(item.text, item, 'text')
    }
  }
}

function isModelEndpoint(url) {
  return typeof url === 'string' && (url.includes('/v1/messages') || url.includes('/chat/completions'))
}

async function bodyOf(input, init) {
  if (init && typeof init.body === 'string') return { text: init.body, commit: (t) => { init.body = t } }
  if (input instanceof Request) {
    const text = await input.clone().text()
    return { text, commit: null, request: input }
  }
  return null
}

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) }
  const fs = globalThis.process?.getBuiltinModule?.('node:fs')
  const path = globalThis.process?.getBuiltinModule?.('node:path')
  const crypto = globalThis.process?.getBuiltinModule?.('node:crypto')
  const readline = globalThis.process?.getBuiltinModule?.('node:readline')
  const log = (line) => {
    try { fs?.appendFileSync(LOG_PATH, `${new Date().toISOString()} ${line}\n`) } catch { /* ignore */ }
  }
  const hashOf = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12)

  const state = {
    // 受保护尾部的基础字符数；实际值还受预算份额约束，见 protectTail()。
    protectChars: cfg.protectChars,
    tailShare: cfg.tailShare,
    // 一次性迁移标记：旧版把小数参数 Math.trunc 成 0 再夹到下限，会留下 0.05/0.1 这种残值。
    fractionFix: 1,
    // >0 = 硬字符预算；0 = 按窗口 × targetRatio 自动算。都作用于「消息正文」，不含系统段。
    budgetChars: cfg.budgetChars,
    targetRatio: cfg.targetRatio,
    contextWindowTokens: cfg.contextWindowTokens,
    // 实测 chars/token：每轮 provider usage 后用 sentChars/prompt 校准，夹在 2~6。
    charsPerToken: clampFloat(cfg.charsPerToken, 2, 6, 3.9),
    maxChars: cfg.maxToolChars,
    // 上一次请求里「消息正文之外」的字符量（系统提示、工具定义、JSON 骨架、转义膨胀），
    // 预算要扣掉它才能守住整包 20%。
    overheadChars: 0,
    fold: null,
    // { start, hash }：折叠切点锚在源历史里的位置与那条消息的指纹。
    // 锚点不动，摘要后第一条消息就不换人，往后的前缀缓存才能连续命中。
    cutAnchor: null,
    last: null,
    tokens: null,
    totals: { runs: 0, trimmed: 0, chars: 0, folded: 0, dropped: 0, tokens: { runs: 0, prompt: 0, completion: 0, cacheRead: 0, cacheWrite: 0 } },
  }
  // 旧版小数参数截断残留的一次性迁移开关；迁移只改 state，落盘推迟到 saveState 就绪后。
  let migrateFraction = false
  try {
    const saved = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'))
    const ver = Number(saved?.v) || 0
    // v8 自己写的状态也要能读回来：这个上界忘了放开，重启就会把 fold 当成空，
    // 摘要正好丢在「预算已经压过、历史又不在窗口里」的时候。
    if (ver >= 1 && ver <= 8) {
      // v4 及以前叫 keepRecentChars（0 = 自动）；v5 叫 protectChars（尾部保护基数）。
      state.protectChars = clamp(saved.protectChars ?? saved.keepRecentChars, 2000, 2_000_000, state.protectChars)
      state.tailShare = clampFloat(saved.tailShare, 0.1, 0.9, state.tailShare)
      state.budgetChars = clamp(saved.budgetChars, 0, 20_000_000, 0)
      state.targetRatio = clampFloat(saved.targetRatio, 0.05, 0.9, state.targetRatio)
      // 没标记且比值仍停在下限 → 旧版截断残留：复位默认值并打标记，之后按用户实际值走。
      if (saved.fractionFix) state.fractionFix = 1
      else if (state.targetRatio <= 0.05 && state.tailShare <= 0.1) {
        state.targetRatio = cfg.targetRatio
        state.tailShare = cfg.tailShare
        migrateFraction = true
      }
      state.contextWindowTokens = clamp(saved.contextWindowTokens, 100_000, 20_000_000, state.contextWindowTokens)
      state.charsPerToken = clampFloat(saved.charsPerToken, 2, 6, state.charsPerToken)
      // v6 及以前的 charsPerToken 出自漏算缓存 token 的旧公式（恒被夹到上限 6），作废重测。
      if (ver <= 6) state.charsPerToken = clampFloat(cfg.charsPerToken, 2, 6, 3.9)
      state.maxChars = clamp(saved.maxChars, 80, 8000, state.maxChars)
      state.overheadChars = Number.isFinite(saved.overheadChars) ? Math.max(0, saved.overheadChars) : 0
      // v8：摘要 = 手写正文（summary）+ 自动滚动概览（digest）。
      // 旧版只有 summary，切点推进多远都还是那段字，模型越聊越瞎。
      state.fold = saved.fold && typeof saved.fold.summary === 'string' ? {
        ...saved.fold,
        digest: Array.isArray(saved.fold.digest) ? saved.fold.digest.slice(-80) : [],
        digestDropped: clamp(saved.fold.digestDropped, 0, 1_000_000, 0),
        digestSeen: Array.isArray(saved.fold.digestSeen) ? saved.fold.digestSeen.slice(-400) : [],
      } : null
      state.last = saved.last ?? null
      state.tokens = saved.tokens ?? null
      state.totals = { ...state.totals, ...(saved.totals || {}) }
      state.totals.tokens = { runs: 0, prompt: 0, completion: 0, cacheRead: 0, cacheWrite: 0, ...(state.totals.tokens || {}) }
      // v6 起切点完全由预算现算，不再记 start；archivedMsgs 是「原始历史里已归档的条数」。
      if (state.fold) {
        // v8 起 digest/digestSeen 是折叠摘要的一部分，重建 fold 时必须带上；
        // 漏掉它们会让每次重载把滚动概览清空（12:30/12:40 两次 loaded 都是 digest=0）。
        state.fold = {
          id: state.fold.id, at: state.fold.at, summary: state.fold.summary,
          cards: Array.isArray(state.fold.cards) ? state.fold.cards : [],
          archivedMsgs: clamp(state.fold.archivedMsgs, 0, 1_000_000, 0),
          digest: Array.isArray(state.fold.digest) ? state.fold.digest.slice(-80) : [],
          digestDropped: clamp(state.fold.digestDropped, 0, 1_000_000, 0),
          digestSeen: Array.isArray(state.fold.digestSeen) ? state.fold.digestSeen.slice(-400) : [],
        }
      }
      // 切点锚点：折叠摘要之后那条消息的指纹。只要它还在、锚点到尾部没涨过预算的 3/4，
      // 切点就不动；旧状态没有这个字段，首次重算一次后记上。
      const ca = saved.cutAnchor
      state.cutAnchor = ca && Number.isInteger(ca.start) && ca.start > 0 && /^[0-9a-f]{12}$/.test(String(ca.hash))
        ? { start: ca.start, hash: String(ca.hash) }
        : null
      // v4 以前「60K 字符 / 20 条」是旧默认截断；升级时还原成自动预算，免得把旧口径带进来。
      if (ver <= 4 && state.protectChars === 60_000) state.protectChars = cfg.protectChars
    }
  } catch { /* 首次运行 */ }

  // 冷库与折叠档案：启动时流式扫 id/hash 去重（fold-archive 可达数百 MB，全量 readFileSync 会吃满 Node 堆）
  const scanMetaSync = (file, kind) => {
    const ids = new Set()
    let count = 0
    let bytes = 0
    try {
      const fd = fs.openSync(file, 'r')
      const chunk = 4 * 1024 * 1024
      const buf = Buffer.alloc(chunk)
      let rest = ''
      const push = (line) => {
        if (!line) return
        count++
        // 折叠档案的键有三代：新格式 seg-<hash(正文)>、自动占位 d-<hash(正文)>、老格式只有折叠 id。
        // 2026-12-09 修：原来只抓 "id"，而运行时去重键是 seg-<hash>（写在 seg 字段/正文里），
        // 两把键对不上 ⇒ 重启后同一段原文每轮重写一遍（753MB 里 41% 是这么来的）。
        const m = kind === 'tool'
          ? line.match(/"h":"([0-9a-f]{12})"/)
          : (line.match(/"seg":"([^"]+)"/) || line.match(/"id":"(d-[^"]+)"/) || line.match(/"id":"([^"]+)"/))
        if (m) ids.add(m[1])
      }
      for (;;) {
        const n = fs.readSync(fd, buf, 0, chunk, null)
        if (n <= 0) break
        bytes += n
        const text = rest + buf.toString('utf8', 0, n)
        const lines = text.split('\n')
        rest = lines.pop() || ''
        for (const line of lines) push(line)
      }
      push(rest)
      fs.closeSync(fd)
    } catch { /* 还不存在 */ }
    return { ids, count, bytes }
  }

  const toolMeta = scanMetaSync(TOOL_ARCHIVE, 'tool')
  const seen = toolMeta.ids
  let toolLines = toolMeta.count
  let toolBytes = toolMeta.bytes
  const foldMeta = scanMetaSync(FOLD_ARCHIVE, 'fold')
  const seenFold = foldMeta.ids
  let foldArchiveLines = foldMeta.count

  // 冷库（2026-12-09）：新写入全部走分块+索引；旧单文件只读兼容（迁移脚本把旧档转进冷库后移走）。
  const cold = createCold({
    fs, path, crypto, root: path.join(HX, 'cold'), log,
    chunkChars: config.coldChunkChars,
    chunkMsgs: config.coldChunkMsgs,
    toolChunkMsgs: config.coldToolChunkMsgs,
    maxChunks: config.coldMaxChunks,
  })
  cold.loadIndex()
  // 水位恢复双保险：状态里丢了 archivedMsgs，也能从冷库索引（同段 max from+msgs）补回来。
  if (state.fold) {
    const water = cold.foldWater(state.fold.id)
    if (water > (state.fold.archivedMsgs | 0)) state.fold.archivedMsgs = water
  }

  let pending = []
  // 2026-12-09 冷库改造后 flush 只做一件事：把待写工具记录交给分块存储。
  // 旧「单文件追加 + 超 32MB 整文件轮转」退役——分块本身有界，不再需要轮转。
  const flush = () => {
    try {
      if (pending.length) {
        const recs = pending
        pending = []
        cold.appendTool(recs)
        toolLines += recs.length
        toolBytes += recs.reduce((n, r) => n + (r.text || '').length + 1, 0)
      }
    } catch (err) {
      log(`archive write failed: ${err?.message || err}`)
      pending = []
    }
  }

  const archiveTool = (text, idx) => {
    const h = hashOf(text)
    if (seen.has(h)) return
    seen.add(h)
    pending.push({ h, at: new Date().toISOString(), msg: idx, chars: text.length, text })
  }

  // 折叠档案按「已归档条数」增量写：切点后移时只补新折进来的尾巴，不重复整段。
  // 折叠档案按「已归档条数」增量写；列表被宿主重建变短时（水位 > 当前长度）
  // 从头归档，靠内容 hash 去重。旧实现遇到 list.length <= 水位就 return，
  // 结果是 11-29 12:18 之后折掉的消息再没进过档案（水位停在 7333）。
  // 2026-12-09 改造：写冷库分块（一段增长只写新块），不再整段拼一行写单文件。
  const archiveFold = (fold, foldedMsgs) => {
    if (!foldedMsgs.length) return
    const from = fold.archivedMsgs | 0
    const rebuilt = foldedMsgs.length <= from
    const chunk = rebuilt ? foldedMsgs : foldedMsgs.slice(from)
    if (!chunk.length) return
    try {
      // 契约：传完整消息数组 + 水位，由冷库内部 slice（rebuild 时水位归零全量重放，内容 hash 去重）。
      const saved = cold.appendFold(fold, foldedMsgs, rebuilt ? 0 : from)
      fold.archivedMsgs = foldedMsgs.length
      // rebuild 且冷库已覆盖是常态（迁移块挡重写），不刷日志；增量被覆盖才记一条。
      if (!saved.length && !rebuilt) log(`fold ${fold.id} already cold at water ${fold.archivedMsgs}`)
    } catch (err) {
      // 写失败不推水位：下一轮重试；已落过的块靠内容 hash 去重，不会写重。
      log(`fold cold write failed: ${err?.message || err}`)
    }
  }

  // 一条消息压成摘要里的一行：谁说的 + 前 N 字。工具结果只留开头，够模型认出「那条命令」。
  const digestLine = (m) => {
    if (!m) return ''
    let text = ''
    if (typeof m.content === 'string') text = m.content
    else if (Array.isArray(m.content)) {
      const parts = []
      for (const b of m.content) {
        if (typeof b?.text === 'string' && b.text) parts.push(b.text)
        else if (b?.type === 'tool_use') parts.push(`[调 ${b.name || '工具'}]`)
        else if (b?.type === 'tool_result') {
          const t = typeof b.content === 'string' ? b.content : Array.isArray(b.content) ? b.content.map((x) => x?.text || '').join(' ') : ''
          if (t) parts.push(t)
        }
      }
      text = parts.join(' ')
    }
    text = text.replace(/\s+/g, ' ').trim()
    if (!text) return ''
    const userText = m.role === 'user' && Array.isArray(m.content) && m.content.some((b) => typeof b?.text === 'string' && b.text.trim())
    // 系统注入（审批策略通知、运行时快照、指令块）也会以 user 身份进来，别记成「主人」说的。
    const systemish = m.role === 'user' && /^(The user changed the approval policy|Current runtime context\.|Current working directory:|Instructions from:|<system-reminder>|Tokens prefixed with|Approval prompts are disabled)/.test(text)
    const role = m.role === 'assistant' ? '本鲸' : systemish ? '系统' : userText ? '主人' : hasToolResult(m) ? '工具' : '系统'
    const cap = clamp(state.digestLineChars, 24, 400, 96)
    return `${role}：${text.length > cap ? `${text.slice(0, cap)}…` : text}`
  }

  // 切点推进时把新折掉的消息追加进滚动摘要（hash 去重，按条数截断）。
  // 摘要不能只靠模型手写：手写一次覆盖不了后面几天折掉的东西。
  const appendDigest = (fold, msgs) => {
    if (!fold || !msgs.length) return
    if (!Array.isArray(fold.digest)) fold.digest = []
    const seen = new Set(Array.isArray(fold.digestSeen) ? fold.digestSeen : [])
    // 一次折几千条时只取「任务开头 3 条 + 最近 37 条」，中间的明细留在档案里。
    const pick = msgs.length > 120 ? [...msgs.slice(0, 3), ...msgs.slice(-37)] : msgs
    for (const m of pick) {
      const h = hashOf(JSON.stringify(m))
      if (seen.has(h)) continue
      seen.add(h)
      const line = digestLine(m)
      if (line) fold.digest.push(line)
    }
    fold.digestSeen = [...seen].slice(-400)
    const cap = clamp(state.digestLimit, 4, 80, 24)
    if (fold.digest.length > cap) {
      fold.digestDropped = clamp((fold.digestDropped | 0) + fold.digest.length - cap, 0, 1_000_000, 0)
      fold.digest = fold.digest.slice(-cap)
    }
  }

  const FOLD_HEAD = '【系统注入 · 会话折叠摘要（非用户发言，供参考；全文在冷库，sed_recall 可查）】'
  const isFoldPlaceholder = (m) => Array.isArray(m?.content) && m.content.some((b) => typeof b?.text === 'string' && b.text.startsWith(FOLD_HEAD))
  const foldText = (fold) => {
    const parts = [FOLD_HEAD]
    const head = String(fold.summary || '').trim()
    if (head) parts.push(head)
    const digest = Array.isArray(fold.digest) ? fold.digest : []
    if (digest.length) parts.push(`【最近折叠 · 近 ${digest.length} 条】\n${digest.map((l) => `· ${l}`).join('\n')}`)
    const rest = fold.digestDropped | 0
    if (rest > 0) parts.push(`（更早的 ${rest} 条只有原文，sed_recall 按线索查）`)
    return parts.join('\n')
  }

  // 自动占位折叠：按内容 hash 幂等，同一段只进档案一次（2026-12-09 写冷库分块）。
  const archiveDrop = (chunk) => {
    const text = chunk
      .map((m) => {
        const role = m?.role || '?'
        const body = typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content ?? '')
        return `${role}: ${body}`
      })
      .join('\n')
    const id = `d-${hashOf(text)}`
    if (seenFold.has(id)) return
    try {
      cold.appendFold({ id }, chunk, 0)
      seenFold.add(id)
    } catch (err) {
      log(`drop cold write failed: ${err?.message || err}`)
    }
  }

  const appendFolds = (row) => {
    try {
      fs.mkdirSync(path.dirname(FOLDS), { recursive: true })
      fs.appendFileSync(FOLDS, `${JSON.stringify(row)}\n`)
    } catch (err) {
      log(`folds write failed: ${err?.message || err}`)
    }
  }

  const readFolds = (limit = 200) => {
    try {
      const lines = fs.readFileSync(FOLDS, 'utf8').split('\n').filter(Boolean)
      const rows = []
      for (const line of lines.slice(-limit)) {
        try { rows.push(JSON.parse(line)) } catch { /* skip */ }
      }
      return rows
    } catch { return [] }
  }

  const foldCount = () => {
    const rows = readFolds()
    const live = new Map()
    for (const r of rows) {
      if (r.ev === 'fold') live.set(r.id, r)
      else if (r.ev === 'drop') live.delete(r.id)
    }
    return live
  }

  // 忆潮的卡数：只读目录，不碰忆潮内部
  const cardCount = () => {
    try { return fs.readdirSync(NOTES_DIR).filter((n) => n.endsWith('.md')).length } catch { return 0 }
  }

  // —— 冷库流动性：热台账 + 归档目录 ——
  let heat = null
  let heatTimer = null
  const loadHeat = () => {
    if (heat) return heat
    heat = { tool: {}, fold: {} }
    try {
      const raw = JSON.parse(fs.readFileSync(SLIM_HEAT, 'utf8'))
      if (raw && typeof raw === 'object') {
        if (raw.tool && typeof raw.tool === 'object') heat.tool = raw.tool
        if (raw.fold && typeof raw.fold === 'object') heat.fold = raw.fold
      }
    } catch { /* 首次运行 */ }
    return heat
  }
  const saveHeat = () => {
    if (heatTimer) return
    heatTimer = setTimeout(() => {
      heatTimer = null
      try {
        fs.mkdirSync(path.dirname(SLIM_HEAT), { recursive: true })
        fs.writeFileSync(SLIM_HEAT, `${JSON.stringify(heat)}\n`)
      } catch { /* ignore */ }
    }, 2000)
    heatTimer.unref?.()
  }
  // 召回命中 = 使用一次：记一笔，长期没人翻的条目才能被沉下去（用进废退）
  const touchArchive = (kind, id) => {
    if (!id) return
    const h = loadHeat()
    const key = kind === 'tool' ? 'tool' : 'fold'
    const rec = h[key][id] || { hits: 0, lastHit: null }
    rec.hits += 1
    rec.lastHit = new Date().toISOString()
    h[key][id] = rec
    saveHeat()
  }
  const listArchiveFiles = (kind) => {
    try {
      return fs
        .readdirSync(ARCHIVE_DIR)
        .filter((n) => n.startsWith(`${kind}-archive-`) && n.endsWith('.jsonl'))
        .sort()
        .reverse()
        .map((n) => path.join(ARCHIVE_DIR, n))
    } catch { return [] }
  }

  // 工具冷库召回（2026-12-09 改造）：先查分块冷库（全档可查、块级倒序、命中即停），
  // 旧单文件档案还在时补查（迁移脚本转完自动失效）。
  const recallTools = (words, limit) => {
    const out = cold.searchTool(words, limit)
    if (out.length < limit) {
      for (const file of [TOOL_ARCHIVE, ...listArchiveFiles('tool')]) {
        if (out.length >= limit) break
        let raw = ''
        try { raw = fs.readFileSync(file, 'utf8') } catch { continue }
        const lines = raw.split('\n').filter(Boolean)
        for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
          let rec
          try { rec = JSON.parse(lines[i]) } catch { continue }
          if (!rec || typeof rec.text !== 'string' || out.some((m) => m.h === rec.h)) continue
          const lower = rec.text.toLowerCase()
          if (!words.every((w) => lower.includes(w))) continue
          const pos = lower.indexOf(words[0])
          const from = Math.max(0, pos - 120)
          out.push({
            kind: 'tool', h: rec.h, at: rec.at, chars: rec.chars,
            archived: file !== TOOL_ARCHIVE,
            snippet: `${from > 0 ? '…' : ''}${rec.text.slice(from, from + 320)}${from + 320 < rec.text.length ? '…' : ''}`,
          })
        }
      }
    }
    for (const m of out) touchArchive('tool', m.h)
    return out
  }

  const recallFolds = (words, limit) => {
    const live = foldCount()
    const rows = readFolds(400)
    const byId = new Map()
    for (const r of rows) if (r.ev === 'fold' && live.has(r.id)) byId.set(r.id, r)
    const out = []
    for (const [id, fold] of [...byId.entries()].reverse()) {
      const lower = `${fold.summary} ${(fold.cards || []).join(' ')}`.toLowerCase()
      if (!words.every((w) => lower.includes(w))) continue
      touchArchive('fold', id)
      out.push({ kind: 'fold', id, at: fold.at, summary: fold.summary, cards: fold.cards || [], note: '原文在冷库，可用 sed_recall 再查' })
      if (out.length >= limit) break
    }
    return out
  }

  // 折叠原文召回（2026-12-09 改造）：分块冷库按索引倒序读块、命中即停，全档可查；
  // 旧的「16MB 尾窗 / 12MB 单行跳过」限制随单文件档案一起退役。旧档案还在时补查。
  // opts.ids：按段 id 精读（此时不按 cue 匹配，走 readFoldSeg）。
  const recallFoldArchive = (words, limit, opts = {}) => {
    const ids = Array.isArray(opts.ids) && opts.ids.length ? opts.ids.map(String) : null
    const out = cold.searchFold(words, limit, { ids })
    if (!ids && out.length < limit) {
      const seen = new Set()
      const scanFile = (file, archived) => {
        if (out.length >= limit) return
        let raw = ''
        let fromTail = false
        try {
          const size = fs.statSync(file).size
          if (size <= 16 * 1024 * 1024) {
            raw = fs.readFileSync(file, 'utf8')
          } else {
            const fd = fs.openSync(file, 'r')
            const buf = Buffer.alloc(16 * 1024 * 1024)
            fs.readSync(fd, buf, 0, buf.length, size - buf.length)
            fs.closeSync(fd)
            raw = buf.toString('utf8')
            fromTail = true
          }
        } catch { return }
        const lines = raw.split('\n').filter(Boolean)
        if (fromTail && lines.length) lines.shift() // 窗口首行可能从中间截断
        for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
          const line = lines[i]
          if (line.length > 12 * 1024 * 1024) continue
          let rec
          try { rec = JSON.parse(line) } catch { continue }
          if (!rec || typeof rec.text !== 'string') continue
          const id = rec.id || '?'
          if (seen.has(id)) continue
          const lower = rec.text.toLowerCase()
          if (!words.every((w) => lower.includes(w))) continue
          // 匹配成功才占坑（2026-12-09）：原来先 seen.add 再匹配，同一折叠段的旧版本行
          // 在新版没命中的时候会被永久跳过，词明明在旧版原文里却召回不到。
          seen.add(id)
          const pos = lower.indexOf(words[0])
          const from = Math.max(0, pos - 160)
          out.push({
            kind: 'fold-original', id, at: rec.at, chars: rec.text.length, archived,
            snippet: `${from > 0 ? '…' : ''}${rec.text.slice(from, from + 560)}${from + 560 < rec.text.length ? '…' : ''}`,
          })
        }
      }
      scanFile(FOLD_ARCHIVE, false)
      for (const f of listArchiveFiles('fold')) scanFile(f, true)
    }
    for (const m of out) touchArchive('fold', m.id)
    return out
  }

  let saveTimer = null
  const saveState = () => {
    if (saveTimer) return
    saveTimer = setTimeout(() => {
      saveTimer = null
      try {
        fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true })
        fs.writeFileSync(STATE_PATH, `${JSON.stringify({ v: 8, ...state }, null, 1)}\n`)
      } catch { /* ignore */ }
    }, 2000)
    saveTimer.unref?.()
  }
  // 迁移值已挂在 state 上，等 saveState 就绪后落盘一次（内部有 2s 去抖）。
  if (migrateFraction) saveState()

  const statusOf = () => {
    const live = foldCount()
    const budget = budgetChars()
    const bodyChars = state.last?.bodyChars ?? null
    return {
      mode: 'budget-first',
      budgetChars: budget,
      // 实际生效的受保护尾部 = min(基数, 预算份额)，见 protectTail()。
      protectChars: protectTail(),
      protectBase: state.protectChars,
      tailShare: state.tailShare,
      targetRatio: state.targetRatio,
      charsPerToken: state.charsPerToken,
      overheadChars: state.overheadChars,
      maxToolChars: state.maxChars,
      // 占用百分比按「正文 char / 预算 char」算；预算已扣掉正文外开销，所以这就是整包占比。
      budgetUsedPercent: bodyChars != null && budget > 0 ? Math.round((bodyChars / budget) * 100) : null,
      // 折叠建议（2026-11-29 主人要）：给模型一句话判断，省得每次自己比数字。
      suggest: (() => {
        if (bodyChars == null || !budget) return { 占用: null, 建议: '等下一轮拿到实测用量再判断' }
        const pct = Math.round((bodyChars / budget) * 100)
        if (pct >= 85) return { 占用: `${pct}%`, 建议: '建议立刻 sed_fold：写一段能替代原文的摘要折掉最老段；不折下一轮会自动占位折叠，摘要会缺语义' }
        if (pct >= 60) return { 占用: `${pct}%`, 建议: '接近预算：可以 sed_fold 主动折一段并写好摘要' }
        return { 占用: `${pct}%`, 建议: '无需折叠' }
      })(),
      bodyChars,
      bodyBeforeChars: state.last?.before ?? null,
      toolResultChars: state.last?.toolChars ?? null,
      trimmedChars: state.last?.chars ?? null,
      trimmedBlocks: state.last?.trimmed ?? null,
      droppedMessages: state.last?.dropped ?? null,
      foldedMessages: state.last?.folded ?? null,
      tokens: state.tokens,
      fold: state.fold ? {
        id: state.fold.id, at: state.fold.at, archivedMsgs: state.fold.archivedMsgs, cards: state.fold.cards || [],
        digestLines: Array.isArray(state.fold.digest) ? state.fold.digest.length : 0,
        digestDropped: state.fold.digestDropped | 0,
        lastDigest: Array.isArray(state.fold.digest) && state.fold.digest.length ? state.fold.digest[state.fold.digest.length - 1] : null,
      } : null,
      last: state.last,
      totals: state.totals,
      // foldLines 数的是 fold-archive.jsonl；foldsPath 是手写折叠台账，两回事，路径别混。
      archive: { toolLines, toolBytes, foldLines: foldArchiveLines, foldArchivePath: FOLD_ARCHIVE, foldsPath: FOLDS, cold: cold.status() },
      huixiangCards: cardCount(),
      freshness: freshnessOf(),
    }
  }

  // 注入行必须字节稳定：系统提示里写任何会变的数字（折叠条数、摘要尾行），每轮都会
  // 废掉整段前缀缓存（包括 tools 定义）。所以这里只说「有折叠摘要、它是系统注入」。
  const statusLine = () => (state.fold
    ? '【上下文】对话头部有一段折叠摘要，标「系统注入」的不是用户发言；更早原文在冷库，sed_recall 可查，报账用 sed_status。'
    : '')

  const originalFetch = globalThis.__contextSlimBaseFetch || globalThis.fetch
  globalThis.__contextSlimBaseFetch = originalFetch
  globalThis.__contextSlimGeneration = (globalThis.__contextSlimGeneration || 0) + 1
  const generation = globalThis.__contextSlimGeneration
  void generation

  // 真实 token 数：provider 在 SSE 里自带 usage（message_start 的 input、message_delta 的 output）。
  // 只旁路嗅探一份拷贝，不动响应本体，不额外请求。
  const sniffUsage = (stream, sentChars) => {
    void (async () => {
      const decoder = new TextDecoder()
      const reader = stream.getReader()
      let buf = ''
      let prompt = 0
      let completion = 0
      let cacheRead = 0
      let cacheWrite = 0
      const eat = (line) => {
        const s = line.trim()
        if (!s.startsWith('data:')) return
        const raw = s.slice(5).trim()
        if (!raw || raw === '[DONE]') return
        let obj
        try { obj = JSON.parse(raw) } catch { return }
        const u = obj?.type === 'message_start' ? obj?.message?.usage : obj?.usage
        if (!u || typeof u !== 'object') return
        const p = Number.isFinite(u.input_tokens) ? u.input_tokens : Number.isFinite(u.prompt_tokens) ? u.prompt_tokens : null
        if (p !== null) prompt = p
        const c = Number.isFinite(u.output_tokens) ? u.output_tokens : Number.isFinite(u.completion_tokens) ? u.completion_tokens : null
        if (c !== null) completion = c
        if (Number.isFinite(u.cache_read_input_tokens)) cacheRead = u.cache_read_input_tokens
        if (Number.isFinite(u.cache_creation_input_tokens)) cacheWrite = u.cache_creation_input_tokens
      }
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buf += decoder.decode(value, { stream: true })
          const lines = buf.split('\n')
          buf = lines.pop() ?? ''
          for (const line of lines) eat(line)
        }
        eat(buf)
      } catch (err) {
        // 引擎在流末尾会 abort 旁路拷贝；AbortError 时已读事件仍然有效，继续用它们报账。
        if (err?.name !== 'AbortError') {
          log(`usage sniff read failed: ${err?.message || err}`)
          return
        }
        log('usage sniff closed early (abort); keeping parsed usage')
        try { eat(buf) } catch {}
      } finally {
        try { void reader.cancel().catch(() => {}) } catch {}
      }
      if (!prompt && !completion) return
      // 用本轮实测校准 chars/token（发出去的整包字符 / 整包 prompt token），下一轮预算才准。
      // Anthropic 语义里 input_tokens 只算未命中缓存的那段，整包 prompt = input + cacheRead + cacheWrite；
      // 漏掉缓存会把比例放大约 40 倍，直接夹到上限 6，预算虚高一倍。
      const totalPromptTokens = prompt + cacheRead + cacheWrite
      if (totalPromptTokens > 0 && Number.isFinite(sentChars) && sentChars > 0) {
        state.charsPerToken = Math.min(6, Math.max(2, Math.round((sentChars / totalPromptTokens) * 100) / 100))
      }
      const tokens = { at: new Date().toISOString(), sentChars: sentChars ?? null, prompt, completion, cacheRead, cacheWrite, total: prompt + completion + cacheRead + cacheWrite }
      state.tokens = tokens
      state.totals.tokens.runs += 1
      state.totals.tokens.prompt += prompt
      state.totals.tokens.completion += completion
      // 累计里也要记缓存：只记 prompt 时 cacheRead 恒 0，报账看起来像从没命中过。
      state.totals.tokens.cacheRead += cacheRead
      state.totals.tokens.cacheWrite += cacheWrite
      saveState()
      log(`usage prompt=${prompt} completion=${completion} cacheRead=${cacheRead} cacheWrite=${cacheWrite} totalPrompt=${totalPromptTokens} cpt=${state.charsPerToken} sent=${sentChars ?? '-'}`)
    })()
  }

  const track = (response, sentChars) => {
    try {
      if (sentChars !== null && state.last) state.last = { ...state.last, sentChars }
      const type = response?.headers?.get?.('content-type') || ''
      if (!response?.ok || !response.body || !type.includes('event-stream')) return response
      const [pass, sniff] = response.body.tee()
      sniffUsage(sniff, sentChars)
      return new Response(pass, { status: response.status, statusText: response.statusText, headers: response.headers })
    } catch (err) {
      log(`usage tee skipped: ${err?.message || err}`)
      return response
    }
  }

  // 目标字符预算：整包（消息正文 + 系统段开销）要落在这以内。
  // 硬预算优先；否则 窗口 × 目标占比 × 实测 chars/token，再扣掉消息之外的开销。
  // 索引新鲜度：报账里显示 DSH 侧视角（引擎派生缓存），和本地量的 bodyChars 不是同一把尺。
  // 事件日志持续写入，派生缓存的 generatedAt 可能滞后；这里把它和目标 session 的 cache 时间对齐。
  const freshnessOf = () => {
    try {
      const dir = `${HOME}/storages/session_projcache/sessions`
      if (!fs.existsSync(dir)) return null
      let best = null
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.json')) continue
        const st = fs.statSync(`${dir}/${f}`)
        if (!best || st.mtimeMs > best.mtimeMs) best = { file: f, mtimeMs: st.mtimeMs }
      }
      if (!best) return null
      const cache = JSON.parse(fs.readFileSync(`${dir}/${best.file}`, 'utf8'))
      const cp = cache?.record?.rows?.contextPressure?.val
      const generatedAt = cache?.generatedAt ? new Date(cache.generatedAt).toISOString() : null
      return {
        session: best.file.replace(/^session-/, '').replace(/\.json$/, ''),
        cacheGeneratedAt: generatedAt,
        cacheAgeMs: generatedAt ? Date.now() - new Date(generatedAt).getTime() : null,
        dshPressureTokens: cp?.pressureTokens ?? null,
        dshWindow: cp?.contextWindow ?? null,
        dshPercent: cp && cp.contextWindow ? Math.round((cp.pressureTokens / cp.contextWindow) * 1000) / 10 : null,
        note: 'DSH 上下文压力来自引擎派生缓存；cacheAgeMs 很大说明索引生成后的事件可能未计入。',
      }
    } catch (e) { return { error: String(e?.message ?? e) } }
  }

  const budgetChars = () => {
    if (state.budgetChars > 0) return state.budgetChars
    const targetTokens = Math.max(10_000, Math.trunc(state.contextWindowTokens * state.targetRatio))
    const chars = Math.trunc(targetTokens * clampFloat(state.charsPerToken, 2, 6, 3.9)) - Math.max(0, state.overheadChars | 0)
    return Math.max(50_000, chars)
  }

  // 受保护尾部大小：基数与预算份额取小，再夹在 [8K, 预算的 80%]。
  // 尾部是「最近的原样窗口」，里面的工具结果不到预算危机不压。
  const protectTail = () => {
    const budget = budgetChars()
    const want = Math.min(state.protectChars | 0, Math.floor(budget * state.tailShare))
    return clamp(want, 8_000, Math.floor(budget * 0.8), 20_000)
  }

  log(`loaded v8 budget-first budget=${budgetChars()} protect=${protectTail()} charsPerToken=${state.charsPerToken} overhead=${state.overheadChars} fold=${state.fold ? state.fold.id : 'none'} digest=${Array.isArray(state.fold?.digest) ? state.fold.digest.length : 0} toolLines=${toolLines} foldLines=${foldArchiveLines}`)

  const transform = (body) => {
    try {
      const parsed = JSON.parse(body.text)
      const src = Array.isArray(parsed?.messages) ? parsed.messages : null
      if (!src || src.length === 0) return null
      // overhead 已知时 budgetChars() 已扣掉它；首轮没测过，就用这一包现算
      // （整包 JSON 减 messages 正文），否则第一轮会按「不含骨架」的预算放过 20%+。
      const measuredOverhead = Math.max(0, body.text.length - bodyChars(src))
      const budget = state.overheadChars > 0
        ? budgetChars()
        : Math.max(50_000, budgetChars() - measuredOverhead)
      const tail = protectTail()
      let list = src
      let folded = 0
      let trimmed = 0
      let chars = 0
      let dropped = 0
      let droppedChars = 0

      // ① 模型写的折叠摘要顶到最前。切点锚在上次用的那条消息上，不每轮按字符重算：
      // 重算会让摘要后第一条消息随新消息逐条换人，从这里往后的前缀缓存全部作废，
      // 每步只剩 system + tools 命中（实测 cacheRead 恒等于工具定义那段）。
      // 推进切点只在：锚点消息在源头找不到（历史被重写），或锚点到尾部涨过预算的 3/4。
      // 硬边界：start 不越过最后一条 assistant —— 那之后是本轮（tool 结果 + 本轮 user）；
      // 折了它模型就看不到当前请求（11-29 实测：用户刚发的请求被换成 11-24 的旧摘要）。
      const lastAssistantIdx = (arr) => {
        for (let i = arr.length - 1; i >= 0; i--) if (arr[i]?.role === 'assistant') return i
        return 0
      }
      let boundary = lastAssistantIdx(list)
      // 短列表不折：消息少于 6 条时折叠切点基本等于「把用户刚说的话折掉」，
      // 而这类请求（8K 字符）本来也远不到预算。等历史长起来再折。
      if (state.fold && list.length >= 6) {
        let start = -1
        const anchor = state.cutAnchor
        if (anchor) {
          const hit = (i) => i >= 0 && i < list.length && hashOf(JSON.stringify(list[i])) === anchor.hash
          let idx = hit(anchor.start) ? anchor.start : -1
          // 前面偶有外部改写（如重放），往后近邻找同一条，找得到就仍算原位。
          for (let i = Math.max(0, anchor.start - 2); idx < 0 && i < list.length; i++) if (hit(i)) idx = i
          if (idx > 0 && bodyChars(list.slice(idx)) <= Math.floor(budget * 0.75)) start = idx
        }
        if (start < 0) {
          // 水位只在「列表还装得下」时作参考：宿主重建历史后列表会变短，不能拿旧水位一刀切。
          const water = (state.fold.archivedMsgs | 0) <= list.length ? state.fold.archivedMsgs | 0 : 0
          start = Math.max(tailStart(list, tail).start, water)
        }
        start = Math.min(start, boundary)
        if (start > 0) {
          appendDigest(state.fold, list.slice(0, start))
          archiveFold(state.fold, list.slice(0, start))
          const moved = !anchor || anchor.start !== start
          state.cutAnchor = { start, hash: hashOf(JSON.stringify(list[start])) }
          if (moved) log(`fold cut -> ${start} (${state.fold.archivedMsgs} archived, digest ${(state.fold.digest || []).length})`)
          list = [{ role: 'user', content: [{ type: 'text', text: foldText(state.fold) }] }, ...list.slice(start)]
          folded = start
        }
      }
      // 短列表：不折任何消息，但摘要仍要顶到最前——这是跨窗口记忆的入口：
      // 新开的窗口只有两三条消息，宿主不会让它折，可它得知道别的窗口聊过什么。
      if (state.fold && folded === 0 && list.length < 6 && !isFoldPlaceholder(list[0])) {
        list = [{ role: 'user', content: [{ type: 'text', text: foldText(state.fold) }] }, ...list]
        folded = 1
      }
      // 切点后移出来的增量归档立刻落盘：不超预算时不会走到下面的 flush，
      // 留在内存里进程一重启就丢。
      flush()

      // ② 未超预算就原样发，只做上面的折叠切点替换。
      let total = bodyChars(list)
      if (total > budget) {
        const target = Math.floor(budget * 0.9)
        // 2a：受保护区之外的工具结果先压成占位（原文进冷库，无损可找回）。
        const cut = tailStart(list, tail).start
        const squeeze = (from, to, limit) => {
          for (let i = from; i < to && total > target; i++) {
            const m = list[i]
            if (!m || !Array.isArray(m.content)) continue
            for (const block of m.content) {
              if (total <= target) break
              if (!block || block.type !== 'tool_result') continue
              jsonBlocks(block, limit, (text, holder, key) => {
                if (total <= target) return
                archiveTool(text, i)
                const stub = STUB(text.length)
                trimmed += 1
                chars += text.length - stub.length
                total -= text.length - stub.length
                holder[key] = stub
              })
            }
          }
        }
        squeeze(0, cut, state.maxChars)
        // 2b：还超，就把受保护区里的工具结果也压掉——预算优先于「原样」。
        squeeze(cut, list.length, Math.max(120, Math.floor(state.maxChars / 2)))
        flush()
        // 2c：还超，就占位折叠最老的对话（只折成段的历史，不折本轮），
        // 原文进折叠档案，摘要里留一行概览，回头能 recall。
        // v8：摘要占位本身不算「历史」，它后面的对话照样可以继续折。
        while (total > Math.floor(budget * 0.95) && list.length > 1) {
          const base = isFoldPlaceholder(list[0]) ? 1 : 0
          const view = base ? list.slice(1) : list
          if (view.length < 2) break
          boundary = lastAssistantIdx(view)
          const cutNow = Math.min(tailStart(view, tail).start, view.length - 1, boundary)
          if (cutNow <= 0) break
          const end = Math.min(safeCut(view, 0, Math.min(cutNow, 2000)), boundary)
          if (end <= 0) break
          const chunk = view.slice(0, end)
          if (bodyChars(chunk) <= 200) break
          if (!state.fold) {
            state.fold = { id: `a-${hashOf(`${Date.now()}-${chunk.length}`).slice(0, 8)}`, at: new Date().toISOString(), summary: '', cards: [], archivedMsgs: 0, digest: [], digestDropped: 0, digestSeen: [] }
            state.cutAnchor = null
          }
          appendDigest(state.fold, chunk)
          archiveDrop(chunk)
          droppedChars += bodyChars(chunk)
          dropped += chunk.length
          state.fold.archivedMsgs = (state.fold.archivedMsgs | 0) + chunk.length
          list = [{ role: 'user', content: [{ type: 'text', text: foldText(state.fold) }] }, ...view.slice(end)]
          total = bodyChars(list)
          flush()
        }
      }

      if (folded === 0 && trimmed === 0 && dropped === 0) return null
      parsed.messages = list
      // 先序列化：overhead 必须是「真正发出去的整包」减正文，
      // 不能用压缩前的 body 减压缩后的正文，那样会把压掉的量也记成开销，下一轮预算越压越小。
      const text = JSON.stringify(parsed)
      // 工具结果总量（压缩后）与正文外开销：报账和下一轮预算都用它。
      let toolChars = 0
      let bodyMsgs = 0
      for (const m of list) {
        bodyMsgs += msgChars(m)
        if (!m || !Array.isArray(m.content)) continue
        for (const block of m.content) {
          if (!block || block.type !== 'tool_result') continue
          if (typeof block.content === 'string') toolChars += block.content.length
          else if (Array.isArray(block.content)) for (const it of block.content) if (typeof it?.text === 'string') toolChars += it.text.length
        }
      }
      state.overheadChars = clamp(text.length - bodyMsgs, 0, 5_000_000, state.overheadChars)
      state.last = { at: new Date().toISOString(), before: body.text.length, after: text.length, toolChars, trimmed, chars, dropped, droppedChars, messages: list.length, folded, bodyChars: bodyMsgs, budget, protect: tail }
      state.totals.runs += 1
      state.totals.trimmed += trimmed
      state.totals.chars += chars
      state.totals.folded = Math.max(state.totals.folded || 0, folded)
      state.totals.dropped = (state.totals.dropped || 0) + dropped
      saveState()
      return { text, folded, dropped }
    } catch (err) {
      log(`sediment skipped: ${err?.message || err}`)
    }
    return null
  }

  globalThis.fetch = async function (input, init) {
    const callArgs = arguments
    let target = callArgs
    let sentChars = null
    try {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : ''
      const method = (init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase()
      if (method === 'POST' && isModelEndpoint(url)) {
        const body = await bodyOf(input, init)
        if (body && body.text) {
          sentChars = body.text.length
          // 每轮都过一遍预算闸门；没超预算、没折叠时 transform 原样返回 null，body 不动。
          const out = transform(body)
          if (out) {
            sentChars = out.text.length
            if (body.commit && init) {
              body.commit(out.text)
              log(`transform trimmed=${state.last?.trimmed ?? 0} folded=${out.folded} dropped=${out.dropped} body ${body.text.length}->${out.text.length} budget=${state.last?.budget ?? 0}`)
            } else if (body.request) {
              log(`transform trimmed=${state.last?.trimmed ?? 0} folded=${out.folded} dropped=${out.dropped} body ${body.text.length}->${out.text.length} (Request)`)
              target = [new Request(body.request, { body: out.text }), init]
            }
          }
        }
      }
    } catch (err) {
      log(`sediment fetch error: ${err?.message || err}`)
    }
    return track(await originalFetch.apply(globalThis, target), sentChars)
  }

  const definitions = [
    {
      name: 'sed_compress',
      description: '调整上下文预算参数：每轮自动守住整包预算（默认窗口的 20%），超了就先把受保护区外的旧工具结果压成占位、再折最老的对话。一般不用调，除非想换目标占比或尾部保护大小。',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          budgetChars: { type: 'number', description: '硬字符预算（作用于消息正文）。0 = 按窗口 × targetRatio 自动算（默认）。' },
          protectChars: { type: 'number', description: '受保护尾部的基础字符数（默认 30000），最近这么多字符的对话优先原样保留。' },
          tailShare: { type: 'number', description: '预算分给受保护尾部的份额 0.1~0.9（默认 0.6）。' },
          targetRatio: { type: 'number', description: '整包目标占窗口的比例 0.05~0.9（默认 0.2）。' },
          maxChars: { type: 'number', description: '工具结果占位阈值：超过这么多字符才压（默认 400）。' },
        },
      },
      output: TEXT({ type: 'object' }),
      isConcurrencySafe: () => false,
      execute: async (args = {}) => {
        state.budgetChars = clamp(args.budgetChars, 0, 20_000_000, state.budgetChars)
        state.protectChars = clamp(args.protectChars, 2000, 2_000_000, state.protectChars)
        state.tailShare = clampFloat(args.tailShare, 0.1, 0.9, state.tailShare)
        state.targetRatio = clampFloat(args.targetRatio, 0.05, 0.9, state.targetRatio)
        state.maxChars = clamp(args.maxChars, 80, 8000, state.maxChars)
        saveState()
        log(`tool sed_compress budget=${budgetChars()} protect=${protectTail()} share=${state.tailShare} maxChars=${state.maxChars}`)
        return { ok: true, ...statusOf(), note: '下一轮生效。想立刻收尾就用 sed_fold 写摘要。' }
      },
    },
    {
      name: 'sed_fold',
      description: '手动折叠早期对话：把摘要顶到最前。切点由预算自动算（受保护尾部之外最老的那段），摘要要能替代原文。折叠前把值得长期记的事用 tide_remember 写卡，摘要里引用卡 id。不调它也会在超预算时自动占位折叠；调它可给自动折叠换一段更好的摘要。',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          summary: { type: 'string', description: '你自己写的折叠摘要：这段聊了什么、决定了什么、还剩什么没做。要能替代原文。' },
          cards: { type: 'array', items: { type: 'string' }, maxItems: 10, description: '这段里相关的忆潮卡 id（可选），会写进 folds.jsonl。' },
        },
        required: ['summary'],
      },
      output: TEXT({ type: 'object' }),
      isConcurrencySafe: () => false,
      execute: async (args = {}) => {
        const summary = String(args.summary || '').trim()
        if (!summary) return { ok: false, error: 'summary 不能为空：写一段能替代原文的摘要' }
        const id = `f-${hashOf(summary + Date.now()).slice(0, 8)}`
        const prev = state.fold
        const fold = {
          id,
          at: new Date().toISOString(),
          summary,
          cards: Array.isArray(args.cards) ? args.cards.slice(0, 10).map(String) : [],
          // 手写摘要换的是「正文」，不该重置归档水位和滚动概览：
          // 归零会让下一轮把整段历史重新归档一遍，概览也会丢。
          archivedMsgs: prev?.archivedMsgs | 0,
          digest: Array.isArray(prev?.digest) ? prev.digest : [],
          digestDropped: prev?.digestDropped | 0,
          digestSeen: Array.isArray(prev?.digestSeen) ? prev.digestSeen : [],
        }
        state.fold = fold
        saveState()
        appendFolds({ ev: 'fold', id, at: fold.at, summary, cards: fold.cards })
        log(`tool sed_fold id=${id} archived=${fold.archivedMsgs}`)
        return {
          ok: true,
          fold: { id, at: fold.at, cards: fold.cards, archivedMsgs: fold.archivedMsgs, digestLines: fold.digest.length },
          note: '下一轮请求生效；切点由预算自动定，原文在折叠时进 fold-archive.jsonl。删除用 sed_drop_fold。',
        }
      },
    },
    {
      name: 'sed_drop_fold',
      description: '删除当前折叠摘要：被折掉的早期对话彻底退出上下文（原文仍在 fold-archive.jsonl，忆潮的卡不动）。用于摘要太旧、不需要再占位时。',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: TEXT({ type: 'object' }),
      isConcurrencySafe: () => false,
      execute: async () => {
        const old = state.fold
        state.fold = null
        // 锚点是「旧摘要之后那条消息」的位置，摘要删了它就没意义，留着会让下一段摘要切在旧位置。
        state.cutAnchor = null
        saveState()
        if (old) appendFolds({ ev: 'drop', id: old.id, at: new Date().toISOString() })
        log(`tool sed_drop_fold id=${old?.id || 'none'}`)
        return { ok: true, dropped: old ? old.id : null, note: old ? '摘要已删，原文在 fold-archive.jsonl。' : '当前没有折叠摘要。' }
      },
    },
    {
      name: 'sed_status',
      description: '报账：上一轮请求多大、工具结果占多少、省了多少、折叠几段、忆潮几张卡、冷库/折叠档案多大。压之前先看一眼再决定。',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: TEXT({ type: 'object' }),
      isConcurrencySafe: () => true,
      execute: async () => ({ ok: true, ...statusOf() }),
    },
    {
      name: 'sed_recall',
      description: '按线索回查被精简/折叠掉的内容：旧工具结果原文（冷库）、折叠摘要、折叠段原文。多个词用空格分隔，全部命中才算。给 ids 可按折叠段 id 精读原文。默认倒序（先找最近的）。',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          cue: { type: 'string', description: '线索词，多个词空格分隔。' },
          scope: { type: 'string', enum: ['tools', 'folds', 'both'], description: '查哪里：tools=工具结果冷库，folds=折叠摘要+折叠原文，both=都查（默认）。' },
          ids: { type: 'array', items: { type: 'string' }, description: '按折叠段 id 精读原文（可选；此时不按 cue 匹配，直接返回段开头 4000 字）。' },
          limit: { type: 'number', description: '最多几条，默认 5，上限 8。' },
        },
      },
      output: TEXT({ type: 'object' }),
      isConcurrencySafe: () => true,
      execute: async (args = {}) => {
        const cue = String(args.cue || '').trim()
        const ids = Array.isArray(args.ids) ? args.ids.map(String).filter(Boolean).slice(0, 5) : []
        if (!cue && !ids.length) return { ok: false, error: '给个线索词或段 id' }
        const words = cue.toLowerCase().split(/\s+/).filter(Boolean)
        const scope = ['tools', 'folds', 'both'].includes(args.scope) ? args.scope : 'both'
        const limit = clamp(args.limit, 1, 8, 5)
        const matches = []
        if (ids.length) {
          // 段 id 精读：直接读冷库分块拼全文（迁移前的旧档案没进冷库，这里会明确报没找到）。
          for (const seg of ids) {
            const full = cold.readFoldSeg(seg)
            if (!full.chunks) { matches.push({ kind: 'fold-original', id: seg, error: '冷库里没有这个段（可能还没迁移）' }); continue }
            touchArchive('fold', seg)
            matches.push({ kind: 'fold-original', id: seg, seg, chunks: full.chunks, chars: full.chars, text: full.text.slice(0, 4000), truncated: full.text.length > 4000 })
          }
        } else {
          if (scope !== 'folds') matches.push(...recallTools(words, limit))
          if (scope !== 'tools') matches.push(...recallFolds(words, limit), ...recallFoldArchive(words, limit))
        }
        log(`tool sed_recall cue="${cue}" ids=${ids.length} scope=${scope} hits=${matches.length}`)
        return {
          ok: true, cue, scope, ids, hits: matches.length, matches,
          note: matches.length ? '原文都在冷库（$HOME/huixiang/cold）；对话原话用 tide_evidence 查。' : '没命中；也可以直接重跑那条命令。',
        }
      },
    },
    {
      name: 'sed_settle',
      description: '冷库流动性（分块库）：scan 列沉降候选（只读）；settle 把块移进 cold/archive/（默认演练）；restore 捞回。沉下去的仍能被 sed_recall 查到（命中自动加热）。近期写入/命中、当前折叠摘要引用的原文受保护。',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['scan', 'settle', 'restore'], description: 'scan=列候选（只读）；settle=沉降；restore=捞回。' },
          kind: { type: 'string', enum: ['tool', 'fold', 'all'], description: '只处理某一类（默认 all）。' },
          ids: { type: 'array', items: { type: 'string' }, description: 'settle/restore 的条目 id 白名单（scan 不需要）。' },
          limit: { type: 'number', description: 'scan 最多列几条（默认 20，上限 50）。' },
          dryRun: { type: 'boolean', description: 'true=只报将执行的动作（默认 true）。' },
        },
        required: ['action'],
      },
      output: TEXT({ type: 'object' }),
      isConcurrencySafe: () => false,
      execute: async (args = {}) => {
        const action = ['scan', 'settle', 'restore'].includes(args.action) ? args.action : 'scan'
        const kind = ['tool', 'fold', 'all'].includes(args.kind) ? args.kind : 'all'
        const dryRun = args.dryRun !== false
        const ids = Array.isArray(args.ids) ? args.ids.map(String) : []
        if (action === 'scan') {
          const candidates = settleCandidates(clamp(args.limit, 1, 50, 20))
          log(`tool sed_settle scan n=${candidates.length}`)
          return { ok: true, action, dryRun: true, candidates, total: candidates.length, note: 'scan 只读；settle 时传 ids + dryRun:false 执行。' }
        }
        if (!ids.length) return { ok: false, error: 'settle/restore 需要 ids 白名单' }
        const idSet = new Set(ids)
        const kinds = kind === 'all' ? ['tool', 'fold'] : [kind]
        if (action === 'settle') {
          if (dryRun) {
            const wouldMove = settleCandidates(50).filter((c) => kinds.includes(c.kind) && ids.includes(c.id))
            return { ok: true, action, dryRun: true, wouldMove, note: '演练：以上条目对应的块会移到 cold/archive/。确认后 dryRun:false 执行。' }
          }
          const results = []
          for (const k of kinds) {
            try { results.push(cold.settle(k, idSet)) } catch (e) { results.push({ kind: k, error: String(e?.message || e) }) }
          }
          log(`tool sed_settle settle kinds=${kinds.join(',')} ids=${ids.length}`)
          return { ok: true, action, dryRun: false, results, note: '块已移入 cold/archive/；sed_recall 仍可查，restore 可捞回。' }
        }
        const results = []
        for (const k of kinds) {
          try { results.push(cold.restore(k, idSet)) } catch (e) { results.push({ kind: k, error: String(e?.message || e) }) }
        }
        log(`tool sed_settle restore kinds=${kinds.join(',')} ids=${ids.length}`)
        return { ok: true, action, dryRun: false, results, note: '块已从 cold/archive/ 捞回活跃库。' }
      },
    },
  ]

  // —— 冷库流动性：扫描/沉降/捞回 ——
  // 2026-12-09 改造后数据源是冷库索引（块级元数据），不再流式扫旧单文件；
  // 旧档案在迁移完成前不进沉降（由迁移脚本一次性转进冷库，避免半途移动丢档）。
  const scanActiveMeta = () => cold.settleMeta()

  // 沉降候选：近期写入/命中、当前折叠摘要引用的原文一律保护；其余按「用量 + 陈旧度」排序，
  // 21 天半衰对齐忆潮的用进废退。
  const settleCandidates = (limit) => {
    const h = loadHeat()
    const now = Date.now()
    const cands = []
    for (const r of scanActiveMeta()) {
      const rec = (r.kind === 'tool' ? h.tool : h.fold)[r.id]
      const atMs = r.at ? Date.parse(r.at) : 0
      const lastHitMs = rec?.lastHit ? Date.parse(rec.lastHit) : 0
      if (now - Math.max(atMs, lastHitMs, 0) < 7 * 86400e3) continue
      if (rec && rec.hits > 0 && now - lastHitMs < 30 * 86400e3) continue
      // 只保护「当前摘要引用的那段原文」；退役的旧 fold 可沉（recall 可查、可 restore 捞回）
      if (r.kind === 'fold' && state.fold?.id === r.id) continue
      const hits = rec?.hits || 0
      const ageDays = atMs ? (now - atMs) / 86400e3 : 0
      const score = (hits + 1) / (1 + ageDays / 21)
      cands.push({ kind: r.kind, id: r.id, at: r.at, chars: r.chars, size: r.size, hits, lastHit: rec?.lastHit || null, ageDays: Math.round(ageDays), score: Math.round(score * 100) / 100 })
    }
    cands.sort((a, b) => a.score - b.score || b.size - a.size)
    return cands.slice(0, clamp(limit, 1, 50, 20))
  }

  for (const def of definitions) ctx.effect(() => ctx.tools.register(def), `dsh-memory-system: ${def.name}`)

  ctx.inject(['systemPrompt'], (promptCtx) => {
    promptCtx.effect(
      () =>
        promptCtx.systemPrompt.context({
          name: 'sediment-note',
          order: 950,
          interpolate: false,
          text: (asm) => statusLine(asm),
        }),
      'dsh-memory-system: compress-note',
    )
  })
}
