// 冷库迁移：旧「单文件追加」档案 → 分块冷库（2026-12-09）。
//
// 用法：
//   node scripts/migrate-cold.mjs            # 演练：只统计会写什么，不落盘、不移动
//   node scripts/migrate-cold.mjs --apply    # 真跑：写冷库分块，旧档移进 huixiang/old/
//
// 语义：
//   - 幂等：块文件名按内容 hash，重复跑不会写重；已移走的旧档自动跳过。
//   - fold 旧档每行是「整段快照」（from=0、msgs 递增）或增量行；同一 id 只迁移
//     「from+msgs 最大」的一行（最全版本），否则会把几百份重复快照全搬进冷库。
//   - tool 旧档按 h 去重（保留最后出现的一行）。
//   - 第一次跑请在引擎重启前执行；重启后再跑一次，把旧进程在两次之间新写的行补进来
//     （overlap 由内容 hash 去重，遗漏的增量行会补成新块）。旧档全部移走后脚本自动收敛为 no-op。

import { createReadStream, existsSync, mkdirSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { createCold } from '../lib/cold.js'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as crypto from 'node:crypto'

const HX = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'huixiang')
const COLD = join(HX, 'cold')
const OLD = join(HX, 'old')
const APPLY = process.argv.includes('--apply')
const cold = createCold({ fs, path, crypto, root: COLD, log: () => {} })
cold.loadIndex()

const foldFiles = [join(HX, 'fold-archive.jsonl'), ...globJsonl(join(HX, 'archive'), 'fold-archive-')]
const toolFiles = [join(HX, 'tool-archive.jsonl'), ...globJsonl(join(HX, 'archive'), 'tool-archive-')]

function globJsonl(dir, prefix) {
  try {
    return readdirSync(dir)
      .filter((n) => n.startsWith(prefix) && n.endsWith('.jsonl'))
      .sort()
      .map((n) => join(dir, n))
  } catch { return [] }
}

const human = (n) => `${(n / 1048576).toFixed(1)}MB`

// ── fold：流式扫，每 id 只留 from+msgs 最大的一行（同值取后出现=最后写）──────────
async function scanFold() {
  const per = new Map() // id -> { id, at, from, msgs, chars, text, size }
  const stats = { lines: 0, bad: 0, ids: new Set(), totalChars: 0 }
  for (const file of foldFiles) {
    if (!existsSync(file)) continue
    const rl = createInterface({ input: createReadStream(file), crlfDelay: Infinity })
    for await (const line of rl) {
      if (!line) continue
      stats.lines += 1
      let rec
      try { rec = JSON.parse(line) } catch { stats.bad += 1; continue }
      if (!rec || typeof rec.text !== 'string' || !rec.text) { stats.bad += 1; continue }
      const id = String(rec.id || rec.seg || '?')
      stats.ids.add(id)
      stats.totalChars += rec.text.length
      const water = (Number(rec.from) || 0) + (Number(rec.msgs) || 0)
      const cur = per.get(id)
      const curWater = cur ? (Number(cur.from) || 0) + (Number(cur.msgs) || 0) : -1
      if (!cur || water >= curWater) {
        per.set(id, {
          id,
          at: rec.at || null,
          from: Number(rec.from) || 0,
          msgs: Number(rec.msgs) || 0,
          chars: Number(rec.chars) || rec.text.length,
          text: rec.text,
        })
      }
    }
    // 每读完一个文件，统计里的 text 仍在 per 里；旧文件不删，读到的是快照。
  }
  return { per, stats }
}

// ── tool：按 h 去重 ─────────────────────────────────────────────────────
async function scanTool() {
  const per = new Map()
  const stats = { lines: 0, bad: 0, totalChars: 0 }
  for (const file of toolFiles) {
    if (!existsSync(file)) continue
    const rl = createInterface({ input: createReadStream(file), crlfDelay: Infinity })
    for await (const line of rl) {
      if (!line) continue
      stats.lines += 1
      let rec
      try { rec = JSON.parse(line) } catch { stats.bad += 1; continue }
      if (!rec || typeof rec.text !== 'string' || !rec.h) { stats.bad += 1; continue }
      stats.totalChars += rec.text.length
      per.set(rec.h, rec)
    }
  }
  return { per, stats }
}

function moveOld(file) {
  if (!existsSync(file)) return null
  const kind = file.includes('tool-archive') ? 'tool' : 'fold'
  const name = path.basename(file)
  mkdirSync(join(OLD, kind), { recursive: true })
  let target = join(OLD, kind, name)
  let n = 1
  while (existsSync(target)) {
    target = join(OLD, kind, `${name}.${Date.now()}-${n}`)
    n += 1
  }
  const size = statSync(file).size
  renameSync(file, target)
  return { src: file, dst: target, bytes: size }
}

const run = async () => {
  const fold = await scanFold()
  const tool = await scanTool()
  const before = cold.status()
  const foldPlan = [...fold.per.values()].sort((a, b) => (b.from + b.msgs) - (a.from + a.msgs))
  console.log(`\n== 迁移${APPLY ? '（真跑）' : '演练（不落盘）'} ==`)
  console.log(`fold 旧档：${foldFiles.filter(existsSync).length} 个文件，${fold.stats.lines} 行（坏行 ${fold.stats.bad}），${fold.stats.ids.size} 个段`)
  console.log(`  保留最全版本 ${foldPlan.length} 段：`)
  for (const r of foldPlan) console.log(`    ${r.id}: from=${r.from} msgs=${r.msgs} chars=${r.chars} (${human(r.chars)})`)
  console.log(`tool 旧档：${toolFiles.filter(existsSync).length} 个文件，${tool.stats.lines} 行（坏行 ${tool.stats.bad}），去重后 ${tool.per.size} 条`)
  console.log(`冷库现状：fold ${before.fold.chunks} 块 / tool ${before.tool.chunks} 块`)
  console.log(`迁移后预计：fold +${foldPlan.length} 段，tool +${tool.per.size} 条，旧档 ${foldFiles.length + toolFiles.length} 个移到 ${OLD}`)

  if (!APPLY) {
    console.log('\n演练结束；确认后加 --apply 真跑。')
    return
  }

  let foldChunks = 0
  for (const r of foldPlan) foldChunks += cold.appendFoldRaw(r).length
  let toolBlocks = 0
  toolBlocks += cold.appendTool([...tool.per.values()]).length

  const moved = []
  for (const f of [...foldFiles, ...toolFiles]) {
    const m = moveOld(f)
    if (m) moved.push(m)
  }

  const after = cold.status()
  const manifest = {
    at: new Date().toISOString(),
    mode: 'apply',
    source: { foldLines: fold.stats.lines, foldSegs: foldPlan.length, toolLines: tool.stats.lines, toolRows: tool.per.size },
    written: { foldChunks, toolBlocks },
    coldBefore: before,
    coldAfter: after,
    moved,
  }
  mkdirSync(COLD, { recursive: true })
  writeFileSync(join(COLD, `migrate-${Date.now()}.json`), `${JSON.stringify(manifest, null, 1)}\n`)
  console.log(`\n完成：fold 写到 ${foldChunks} 块，tool 写到 ${toolBlocks} 块；旧档移动 ${moved.length} 个 → ${OLD}`)
  console.log(`冷库现在：fold ${after.fold.chunks} 块 / tool ${after.tool.chunks} 块`)
}

run().catch((err) => {
  console.error('迁移失败：', err)
  process.exit(1)
})
