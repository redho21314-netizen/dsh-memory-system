#!/usr/bin/env node
// 鲸歌使用统计（2026-12-09）：从会话日志聚合 skill 工具调用，写 huixiang/skill-usage.json。
// 为什么需要：技能清单每轮都在，但模型到底加载过几次没有账——面板要显示「用了没有、用了几次」。
// 会话日志是 $DSH_HOME/sessions/--<cwd>--/session-<uuid>/session.v4.jsonl.zstd（多帧 zstd），
// 用系统 zstd 解压后按行找 tool/call 事件。用法：node scripts/skill-usage.mjs
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const sessionsDir = join(HOME, 'sessions')
const outPath = join(HOME, 'huixiang', 'skill-usage.json')

const files = []
try {
  for (const profileDir of readdirSync(sessionsDir, { withFileTypes: true })) {
    if (!profileDir.isDirectory() || profileDir.name.startsWith('.')) continue
    const pdir = join(sessionsDir, profileDir.name)
    for (const sess of readdirSync(pdir, { withFileTypes: true })) {
      if (!sess.isDirectory()) continue
      const f = join(pdir, sess.name, 'session.v4.jsonl.zstd')
      if (existsSync(f)) files.push({ sid: sess.name, f })
    }
  }
} catch (err) {
  console.error('读不到会话目录：', err?.message || err)
  process.exit(1)
}

const bySkill = new Map()
let calls = 0
for (const { sid, f } of files) {
  let raw
  try {
    raw = execFileSync('zstd', ['-dc', f], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  } catch {
    continue
  }
  for (const line of raw.split('\n')) {
    if (!line.includes('"type":"tool/call"')) continue
    let e
    try {
      e = JSON.parse(line)
    } catch {
      continue
    }
    const d = e.data || {}
    if (d.name !== 'skill') continue
    let name = ''
    try {
      name = JSON.parse(d.arguments || '{}').name || ''
    } catch {
      /* 参数坏了就跳过 */
    }
    if (!name) continue
    calls += 1
    const at = Number(e.time) || 0
    const rec = bySkill.get(name) || { name, count: 0, lastUsed: 0, sessions: [] }
    rec.count += 1
    if (at > rec.lastUsed) rec.lastUsed = at
    if (!rec.sessions.includes(sid)) rec.sessions.push(sid)
    bySkill.set(name, rec)
  }
}

const skills = [...bySkill.values()]
  .sort((a, b) => b.count - a.count)
  .map((r) => ({ ...r, lastUsed: r.lastUsed ? new Date(r.lastUsed).toISOString() : '' }))
const out = { generatedAt: new Date().toISOString(), sessions: files.length, totalCalls: calls, skills }
writeFileSync(outPath, JSON.stringify(out, null, 2))
console.log(`skill-usage: ${files.length} 个会话，${calls} 次 skill 调用 → ${outPath}`)
for (const s of skills) console.log(`  ${s.count} x ${s.name}（最后 ${s.lastUsed}）`)
