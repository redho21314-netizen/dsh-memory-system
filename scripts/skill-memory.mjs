#!/usr/bin/env node
// 技能 → 钉住记忆（2026-12-09）：把每个 SKILL.md 的「何时用（whenToUse）」做成一张 pinned
// 记忆卡，每轮注入常驻——技能从此不再只靠「模型自觉去加载」；细节仍用 skill 工具加载原文。
// 固定 id `skill-<name>`，可重复跑（幂等）；停用目录（skills-disabled）里的技能卡会自动 unpin。
// 用法：node scripts/skill-memory.mjs
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { HippocampusStore, DEFAULT_DATA_DIR } from '../lib/store.js'
import { DEFAULT_SKILL_DIRS } from '../lib/skill-lens.js'

const DISABLED_DIR = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'skills-disabled')
const CLEAN = (s) => String(s || '').replace(/\*\*/g, '').replace(/\s+/g, ' ').trim()
const cut = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s))

function readFrontmatter(skillDir, name) {
  const doc = join(skillDir, name, 'SKILL.md')
  let text
  try {
    if (!statSync(doc).isFile()) return null
    text = readFileSync(doc, 'utf8')
  } catch {
    return null
  }
  const take = (key) => {
    const m = text.match(new RegExp(`^${key}:\\s*(.+)$`, 'm'))
    return m ? CLEAN(m[1]) : ''
  }
  const description = take('description')
  if (!description) return null
  return { name, description, whenToUse: take('whenToUse') }
}

function listSkills(dir) {
  let entries = []
  try {
    entries = readdirSync(dir)
  } catch {
    return []
  }
  return entries
    .map((name) => {
      try {
        if (!statSync(join(dir, name, 'SKILL.md')).isFile()) return null
      } catch {
        return null
      }
      return readFrontmatter(dir, name)
    })
    .filter(Boolean)
}

const store = new HippocampusStore(DEFAULT_DATA_DIR)
store.ensure()

const disabledNames = new Set(listSkills(DISABLED_DIR).map((s) => s.name))
const enabled = []
const seen = new Set()
for (const dir of DEFAULT_SKILL_DIRS) {
  for (const skill of listSkills(dir)) {
    if (seen.has(skill.name)) continue
    seen.add(skill.name)
    enabled.push(skill)
  }
}

let created = 0
let updated = 0
let disabled = 0
const today = new Date().toISOString().slice(0, 10)

for (const skill of enabled) {
  const id = `skill-${skill.name}`
  const trigger = skill.whenToUse || skill.description
  const title = `${skill.name}｜${cut(skill.description, 46)}`
  const body = `触发：${cut(trigger, 140)}\n细节：用 skill ${skill.name} 加载全文。`
  const prev = store.get(id)
  store.put({
    ...(prev || {}),
    id,
    kind: 'skill',
    source: 'owner',
    source_date: today,
    pinned: true,
    tags: ['技能', '鲸歌'],
    title,
    body,
    condition: '技能文件更新后重跑 scripts/skill-memory.mjs 同步',
    weight: prev?.weight ?? 1,
    last_hit: prev?.last_hit ?? Date.now(),
    created: prev?.created || new Date().toISOString(),
  })
  if (prev) updated += 1
  else created += 1
}

// 停用目录里的技能：卡保留，但 unpin（不再占每轮注入位）；没有卡的不创建。
for (const name of disabledNames) {
  const id = `skill-${name}`
  const prev = store.get(id)
  if (!prev) continue
  if (prev.pinned !== true) continue
  store.put({ ...prev, pinned: false })
  disabled += 1
}

console.log(
  `skill-memory: 启用技能 ${enabled.length} 个 → 新建 ${created}、更新 ${updated} 张钉住卡；停用并 unpin ${disabled} 张`,
)
