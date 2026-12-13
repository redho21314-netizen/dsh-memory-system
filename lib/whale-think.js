// 鲸歌·思考引擎（原 lib/dream.js，2026-12-13 从忆潮移入鲸歌）。
// 两件事：dreamPass = 闲下来时按主题把散的事归成一条 insight（保留来源、保留矛盾，
// 不把两条冲突的记忆强行合成一个说法）；thinkPass = 在归纳之外再做「想」的部分——
// 跨主题联想（两张卡在说什么同一件事）、矛盾哨兵（哪些说法在打架）、热点未探索（哪些事还没被总结过）、
// 思考日志（每轮干了什么都记进鲸歌数据域）。
// 故意不调模型：本地规则先把结构跑通，写卡还是走 tide_remember / whale_dream 的确认流程。
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tokenize, isDead } from './recall.js'
import { withLock } from './lock.js'

const DAY = 86_400_000

// 归纳条目得是整句（11-14 复核：原先 slice(0,60) 把 16 张归纳卡、37 条来源行全截在半句）。
// 现在按句末标点收口（中英文都认），最长 120 字；退到逗号/英文空格，再不行硬截，结果长度不超过 max。
export const ITEM_MAX = 120
const SENTENCE_ENDS = '。！？；…!?;'
const COMMA_ENDS = '，、,'
const OPENERS = '（「『【《(〔['
export function clipItem(text, max = ITEM_MAX) {
  const limit = Number.isFinite(max) && max >= 1 ? Math.floor(max) : ITEM_MAX
  const s = String(text || '').replace(/\s+/g, ' ').trim()
  if (s.length <= limit) return s
  const win = s.slice(0, limit)
  // 1) 句末标点收口；太靠前的标点不算，免得只剩半句
  let end = -1
  for (let i = win.length - 1; i >= 0; i -= 1) if (SENTENCE_ENDS.includes(win[i])) { end = i; break }
  if (end >= 20) return win.slice(0, end + 1)
  // 2) 退到逗号；英文没有逗号就退到最后一个空格
  let cut = -1
  for (let i = win.length - 1; i >= 20; i -= 1) if (COMMA_ENDS.includes(win[i])) { cut = i; break }
  if (cut < 20) {
    const sp = win.lastIndexOf(' ')
    cut = sp >= 20 ? sp : limit - 1
  }
  let head = win.slice(0, cut)
  // 别停在开括号/空格上，也别把 emoji 的代理对切成一半
  while (head && (OPENERS.includes(head[head.length - 1]) || head[head.length - 1] === ' ')) head = head.slice(0, -1)
  const last = head.charCodeAt(head.length - 1)
  if (head && last >= 0xd800 && last <= 0xdbff) head = head.slice(0, -1)
  return `${head}…`
}


// ── 体积闸（2026-11-16）─────────────────────────────────────────────
// 归纳卡的意义是「把一堆事压薄」，不是把原文再抄一遍。
// 原来每条固定 clip 到 120 字，原文短的时候归纳反而更厚（5 条小事能写出 700 字），
// 进了注入就是拿新长出来的卡去挤真东西。现在按原文总量算预算，写不进去就少写几条。
// 阈值不是拍脑袋：2026-11-16 量了真库 14 天内可归纳的 17 组，原文总量 188–665 字（中位 470）。
// 闸设 400 会砍掉 5/17；设 150 一组不漏，又仍能挡住「两三条十几字的小事」。
export const SRC_MIN_CHARS = 150      // 原文太薄就别归纳：压不薄，写了只是重说一遍
export const INSIGHT_RATIO = 0.6      // 归纳正文 ≤ 它引用的原文总长的 60%
// 地板按实测的两个条目的最小开销定：head 20 + 两条(2×24 字 + 2×27 字 id/来源) + tail 12 ≈ 136，取 140。
// 原来是 100，会让 112、114 这种预算白白走一遍 buildInsightBody 再落回「装不下」。
export const INSIGHT_MIN_BUDGET = 140 // 预算低于这个数也不写，写出来只剩个标题壳（至少得放得下两条）
export const INSIGHT_CAP = 1200       // 绝对上限（注入侧也会截，别让它无限长）

/**
 * 按预算拼归纳正文：先按平常宽度整组写，装不下就把每条压窄，再装不下就少列几条，
 * 被裁掉的那些在正文里留 id 指针——**原文一条不删**，顺着 id 能回原卡。
 */
// 从正文里扒来源 id（旧卡没有 sourceIds 字段时的退路）：只认「（来源 X，id）」这个格式。
// ⚠️ 体积闸裁过的正文里，被裁的条目只剩「另有 N 条…：id、id」那种裸 id，这个正则抓不到——
// 所以新卡优先读 sourceIds，别指望正文（2026-11-16 只读复核指出过这个洞）。
export function idsFromBody(text) {
  return new Set([...String(text || '').matchAll(/（来源 [^，]+，([A-Za-z0-9\u4e00-\u9fff_-]+)）/gu)].map((m) => m[1]))
}

/** 一张卡记着的来源 id：有结构化 sourceIds 就用它，旧卡才退回正文正则。 */
export function sourceIdSet(card) {
  return Array.isArray(card.sourceIds) && card.sourceIds.length
    ? new Set(card.sourceIds)
    : idsFromBody(card.body)
}

export function buildInsightBody(tag, list, conflicts, budget) {
  const head = `这一阵关于「${tag}」攒了 ${list.length} 件事：`
  const tail = conflicts.length
    ? `其中 ${conflicts.join('、')} 还跟别的说法打架，先并排放着，不替谁圆。`
    : '暂时没有互相打架的说法。'
  const line = (c, max) => `- ${clipItem(String(c.body || '').split('\n')[0], max) || '（无正文）'}（来源 ${c.source === 'owner' ? '主人亲口' : '本鲸推的'}，${c.id}）`
  for (const max of [ITEM_MAX, 60, 40, 24]) {
    const body = [head, ...list.map((c) => line(c, max)), tail].join('\n')
    if (body.length <= budget) return body
  }
  // 再装不下就少列几条，被裁掉的留 id 指针。注意「另有 N 条」那行本身也要算进预算
  // （2026-11-16 自查抓到：第一版漏算这行，150 字的预算写出了 179 字）。
  const build = (arr, rest) => {
    const lines = [head, ...arr.map((c) => line(c, 24))]
    if (rest.length) lines.push(`…另有 ${rest.length} 条没挤进来，按 id 回原文看：${rest.map((c) => c.id).join('、')}`)
    lines.push(tail)
    return lines.join('\n')
  }
  // 只塞得进一条就别写了：一句话加个指针不叫归纳，不如让人直接看原文。
  for (let k = list.length; k >= 2; k -= 1) {
    const body = build(list.slice(0, k), list.slice(k))
    if (body.length <= budget) return body
  }
  return ''
}

export function dreamPass(store, opts = {}) {
  // 整趟做梦互斥：两个窗口同时触发时，各自读到同一份「这个主题还没有归纳卡」的快照，
  // 会为同一主题各写一张同质卡（2026-11-21 实测两进程同时做梦归出 2 张）。
  return withLock(join(store.dir, 'dream'), () => dreamPassLocked(store, opts))
}

function dreamPassLocked(store, opts = {}) {
  const now = opts.now ?? Date.now()
  const lookbackDays = opts.lookbackDays ?? 14
  const minGroup = opts.minGroup ?? 2
  const dryRun = opts.dryRun !== false // 默认只演练，落盘得明说
  // 全库只扫一次（11-14 审查：以前每个 tag 组都 store.all()，真库 17 次全库扫、阻塞 1.9–5.9 秒）。
  const allCards = store.all()
  const insightsAll = allCards.filter((c) => c.kind === 'insight')
  // 死卡不进归纳：被接替/已过期的旧说法若经 insight 复活，等于绕过全部死卡闸门（2026-11-21 B2）。
  const cards = allCards.filter((c) => {
    if (c.kind !== 'experience' || isDead(c, now) || !c.created) return false
    // created 坏掉的卡（手改、旧版写坏）永远算不进窗口，别让一张坏卡把整趟做梦拖死（2026-11-21 #40）。
    const t = Date.parse(c.created)
    return Number.isFinite(t) && now - t <= lookbackDays * DAY
  })

  const groups = new Map()
  // 同义 tag 归并（2026-12-09）：同一件事有两个叫法时，按 tag 分组会归出两张近重复卡。
  // 沉沙/沉降是同一个工具的两个名字，先并到「沉降」名下，别让归纳自己给自己注水。
  const TAG_ALIAS = { 沉沙: '沉降' }
  for (const card of cards) {
    for (const tag of card.tags || []) {
      const norm = TAG_ALIAS[tag] || tag
      if (!groups.has(norm)) groups.set(norm, [])
      const arr = groups.get(norm)
      if (!arr.includes(card)) arr.push(card)
    }
  }

  const insights = []
  const skipped = []
  for (const [tag, list] of groups) {
    if (list.length < minGroup) continue
    // 同组里如果已经有一条针对这个标签的概括，就不再重复写。
    // 2026-11-20：这条以前是静默 continue，skipped 里看不见——「梦游为什么没归」说不清。
    // 现在照样跳过，但把理由进分类（C2 验收要的是「skip 理由分类」完整可读）。
    // 死归纳不算「已有同族」：被接替的旧归纳一直占着 tag，同一批事就永远归不出新卡（2026-11-21 Kimi K1）。
    const sameTag = insightsAll.find((c) => !isDead(c, now) && (c.tags || []).includes(tag))
    if (sameTag) {
      skipped.push({ tag, reason: `已有同族归纳卡 ${sameTag.id}，不重复归`, twin: sameTag.id })
      continue
    }
    const ids = list.map((c) => c.id)
    const conflicts = list.filter((c) => c.conflict).map((c) => c.id)
    // 体积闸：先算它引用的原文多厚，归纳不许比原文还厚（2026-11-16）。
    const srcChars = list.reduce((n, c) => n + String(c.body || '').length, 0)
    if (srcChars < SRC_MIN_CHARS) {
      skipped.push({ tag, reason: `原文太薄（${srcChars} 字），压不薄就不归纳`, srcChars })
      continue
    }
    const budget = Math.min(INSIGHT_CAP, Math.floor(srcChars * INSIGHT_RATIO))
    if (budget < INSIGHT_MIN_BUDGET) {
      skipped.push({ tag, reason: `预算只剩 ${budget} 字，装不下两条`, srcChars })
      continue
    }
    const body = buildInsightBody(tag, list, conflicts, budget)
    if (!body) {
      skipped.push({ tag, reason: `预算 ${budget} 字装不下两条（原文 ${srcChars} 字）`, srcChars })
      continue
    }
    const insight = {
      // 同一毫秒对同一 tag 梦两次会撞 id（后写覆盖前写），加 4 位随机尾巴（2026-11-21 #41）。
      id: `ins-${tag.replace(/[^\w\u4e00-\u9fff]+/g, '')}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      kind: 'insight',
      source: 'self',
      tags: [tag, '梦游整理'],
      title: `归纳：${tag}`,
      body,
      weight: 0.8,
      last_hit: now,
      conflict: conflicts.length > 0,
      // 原文指针（结构化）：归纳被裁剩几条也不丢来源，顺着 id 能回原卡。
      sourceIds: ids,
      // 归纳卡也得带边界（13:20 复核：dream 走 store.put，绕过了 tide_remember 的 boundaryDefaults，
      // 每做一次梦就多一张「两样都空」的卡，跟 POLICY_TEXT 自相矛盾）。
      condition: '只归纳这一阵攒下的事；新情况进来就可能不成立',
    }
    // 同题不等于同一张卡（11-14 审查 M3）：不同标签会各自归一次，条目高度重合就成了同质卡。
    // 落盘前挡一道：正文相似度 ≥0.9，或来源 id 集合高度重合（≥0.75 且相似度 ≥0.5），都算同一份整理。
    // 第二判据是 11-14 只读复核补的：库里还留着 60 字截断的旧归纳卡时，正文相似度只有 0.88，会漏。
    // 两边都走 sourceIdSet：新卡读 sourceIds（体积闸会把条目压短，被裁掉的只留在「另有 N 条」那行，
    // 「（来源 X，id）」正则抓不到，2026-11-16 只读复核指出过这个洞），旧卡才退回正文。
    const myIds = new Set(ids)
    const twin = insightsAll
      .filter((c) => !isDead(c, now))
      .map((c) => {
        const sim = bodySimilar(body, c.body)
        const other = sourceIdSet(c)
        let inter = 0
        for (const id of myIds) if (other.has(id)) inter += 1
        const idOverlap = myIds.size + other.size ? (2 * inter) / (myIds.size + other.size) : 0
        return { c, sim, idOverlap }
      })
      .filter((x) => x.sim >= 0.9 || (x.idOverlap >= 0.75 && x.sim >= 0.5))
      .sort((a, b) => b.sim + b.idOverlap - (a.sim + a.idOverlap))[0]
    if (twin) {
      if (!dryRun) store.touch(twin.c.id, now, 'dream-dup')
      skipped.push({ tag, sim: Number(twin.sim.toFixed(2)), idOverlap: Number(twin.idOverlap.toFixed(2)), twin: twin.c.id })
      continue
    }
    if (!dryRun) {
      try {
        store.put(insight)
      } catch (err) {
        // 一张卡写不进（磁盘满/权限/坏 id）不能把整趟做梦带走，记进 skipped 让调用方看得见（2026-11-21 #38）。
        skipped.push({ tag, reason: `落盘失败：${err?.message || err}`, from: ids })
        continue
      }
      // 这一趟新写的也要进快照，否则同一趟里后面的标签组撞不出孪生，会再写一张同质卡（13:20 复核实测 0.951）。
      // dryRun 下没落盘，就不该进快照（2026-11-21 #37）。
      insightsAll.push(insight)
    }
    insights.push({ tag, from: ids, id: insight.id, conflicts })
  }
  return { wrote: insights.length, insights, skipped }
}

/**
 * 两张 insight 正文的字符二元组 Jaccard（11-14 审查 M3 用的就是这把尺子，实测同质卡 0.96/0.98）。
 * 先去掉所有空白，避免换行/缩进把同一句话判定成两句。
 */
export function bodySimilar(a, b) {
  const grams = (s) => {
    const t = String(s || '').replace(/\s+/g, '')
    const set = new Set()
    for (let i = 0; i < t.length - 1; i += 1) set.add(t.slice(i, i + 2))
    return set
  }
  const A = grams(a)
  const B = grams(b)
  if (A.size === 0 || B.size === 0) return 0
  let inter = 0
  for (const x of A) if (B.has(x)) inter += 1
  return inter / (A.size + B.size - inter)
}

/** 给「检索键」用：把一张卡压成一行，方便 grep。 */
export function indexLine(card) {
  return [`#${card.id}`, card.kind, card.source, (card.tags || []).join(','), String(card.body || '').replace(/\s+/g, ' ').slice(0, 80)].join(' | ')
}

export { tokenize }

// ── 思考轮（2026-12-13 移入鲸歌）──────────────────────────────────────────
// 归纳只回答「同一主题的事能不能压成一句」；思考还要回答三个问题：
//   ① 两张看起来不相干的卡，是不是在说同一件事（跨主题联想，只报告不写卡）；
//   ② 哪些说法在打架（矛盾哨兵，只标不删，并排放着）；
//   ③ 哪些事攒了不止一次却从没被归纳过（热点未探索，下一轮 dream 的优先材料）。
// 全部只读；要不要落成卡，由模型走 whale_dream/tide_remember 的确认流程。

const THINK_STOP_TAGS = new Set(['梦游整理', '鲸歌', '忆潮', '沉沙', '沉降', '技能', '技能记忆', '归纳', '记忆系统', 'rootfs'])
const THINK_STOP_WORDS = new Set(['测试', '文件', '因为', '所以', '就是', '这个', '那个', '没有', '可以', '需要', '应该', '一个', '然后', '已经', '现在', '当时', '之后', '之前'])

/** 近期可被思考的卡：窗口内、没死、是经历卡（归纳是对经历的二次加工，不再拿去联想）。 */
export function thinkable(store, now = Date.now(), lookbackDays = 14) {
  return store.all().filter((c) => {
    if (c.kind !== 'experience' || isDead(c, now) || !c.created) return false
    const t = Date.parse(c.created)
    return Number.isFinite(t) && now - t <= lookbackDays * DAY
  })
}

/** 两张卡之间的「说的是同一件事」证据：共享标签、或正文实词交集。 */
function pairEvidence(a, b) {
  const tagsOf = (c) => new Set((c.tags || []).map((t) => String(t).trim()).filter((t) => t && !THINK_STOP_TAGS.has(t)))
  const ta = tagsOf(a)
  const sharedTags = [...tagsOf(b)].filter((t) => ta.has(t))
  const wordsOf = (c) => new Set([...tokenize(`${c.title || ''} ${c.body || ''}`)].filter((w) => w.length >= 2 && !THINK_STOP_WORDS.has(w)))
  const wa = wordsOf(a)
  const sharedWords = [...wordsOf(b)].filter((w) => wa.has(w)).slice(0, 6)
  return { sharedTags, sharedWords, score: sharedTags.length * 3 + sharedWords.length }
}

export function thinkReport(store, opts = {}) {
  const now = opts.now ?? Date.now()
  const lookbackDays = opts.lookbackDays ?? 14
  const limit = Math.min(12, Math.max(1, Math.trunc(Number(opts.limit) || 6)))
  const cards = thinkable(store, now, lookbackDays)
  const all = store.all()

  // ① 跨主题联想：每张卡最多出现在 2 对里，别让一张热卡霸屏。
  const pairs = []
  for (let i = 0; i < cards.length; i += 1) {
    for (let j = i + 1; j < cards.length; j += 1) {
      const a = cards[i]
      const b = cards[j]
      const { sharedTags, sharedWords, score } = pairEvidence(a, b)
      if (!sharedTags.length && sharedWords.length < 3) continue
      pairs.push({ a: a.id, b: b.id, titleA: a.title || '', titleB: b.title || '', sharedTags, sharedWords, score })
    }
  }
  pairs.sort((x, y) => y.score - x.score)
  const usedCount = new Map()
  const associations = []
  for (const p of pairs) {
    if (associations.length >= limit) break
    const ca = usedCount.get(p.a) || 0
    const cb = usedCount.get(p.b) || 0
    if (ca >= 2 || cb >= 2) continue
    usedCount.set(p.a, ca + 1)
    usedCount.set(p.b, cb + 1)
    associations.push(p)
  }

  // ② 矛盾哨兵：冲突卡两两配对（共享标签/正文像）。只报不改：旧说法原文不删。
  const conflicts = all.filter((c) => c.conflict && !isDead(c, now))
  const conflictPairs = []
  for (let i = 0; i < conflicts.length; i += 1) {
    for (let j = i + 1; j < conflicts.length; j += 1) {
      const { sharedTags, sharedWords } = pairEvidence(conflicts[i], conflicts[j])
      if (sharedTags.length || sharedWords.length >= 2) {
        conflictPairs.push({ a: conflicts[i].id, b: conflicts[j].id, titleA: conflicts[i].title || '', titleB: conflicts[j].title || '', sharedTags, hint: '并排放着，不替谁圆；新说法标接替，旧原文保留可回查。' })
      }
    }
  }

  // ③ 热点未探索：窗口内出现 ≥2 次、但还没有存活归纳覆盖的标签。
  const insightTags = new Set(all.filter((c) => c.kind === 'insight' && !isDead(c, now)).flatMap((c) => c.tags || []))
  const tagCount = new Map()
  for (const c of cards) for (const t of c.tags || []) tagCount.set(t, (tagCount.get(t) || 0) + 1)
  const hotUnexplored = [...tagCount.entries()]
    .filter(([tag, n]) => n >= 2 && !insightTags.has(tag) && !THINK_STOP_TAGS.has(tag))
    .sort((x, y) => y[1] - x[1])
    .slice(0, limit)
    .map(([tag, count]) => ({ tag, count }))

  return { associations, conflictPairs: conflictPairs.slice(0, limit), hotUnexplored, scanned: cards.length }
}

/** 思考日志：一轮一行追加进鲸歌数据域（谁触发的、什么时候、干了什么、产出多少）。写坏不影响思考。 */
export function appendThinkLog(logPath, entry) {
  if (!logPath) return false
  try {
    mkdirSync(dirname(logPath), { recursive: true })
    appendFileSync(logPath, `${JSON.stringify({ at: new Date(entry.at || Date.now()).toISOString(), ...entry })}\n`)
    return true
  } catch {
    return false
  }
}

/**
 * 一轮思考：dreamPass（归纳，dryRun 语义不变）+ thinkReport（联想/矛盾/热点）+ 思考日志。
 * 只读分析失败不能把归纳带走；归纳结果仍在返回值里。
 */
export function thinkPass(store, opts = {}) {
  const now = opts.now ?? Date.now()
  const dryRun = opts.dryRun !== false
  const dream = dreamPass(store, { ...opts, dryRun })
  let report
  try {
    report = thinkReport(store, { now, lookbackDays: opts.lookbackDays ?? 14 })
  } catch {
    report = { associations: [], conflictPairs: [], hotUnexplored: [], scanned: 0, error: '联想分析失败' }
  }
  const logged = appendThinkLog(opts.logPath, {
    at: now,
    trigger: opts.trigger || 'manual',
    dryRun,
    wrote: dream.wrote,
    pending: dryRun ? dream.wrote : 0,
    associations: report.associations.length,
    conflictPairs: report.conflictPairs.length,
    hotUnexplored: report.hotUnexplored.length,
    scanned: report.scanned,
  })
  return { ...dream, dryRun, ...report, logged }
}
