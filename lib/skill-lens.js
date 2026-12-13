// 技能联想（2026-12-09）：鲸歌平时只是每轮清单里的一行字，模型很少主动去「加载」。
// 这里按当前任务词从技能库挑 1–2 个命中项，放进注入块，把被动清单变成到点提醒。
// 纯函数、无副作用；目录列表由调用方给（默认是引擎实际加载的两个稳定目录）。
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { tokenize } from './recall.js'

// 引擎实际加载的目录：用户技能（$DSH_HOME/skills）+ preset 内置技能（customSkillDirs）。
export const DEFAULT_SKILL_DIRS = [
  join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'skills'),
  // 本机 checkout 里的 preset 内置技能；别的环境没有这个目录会自动跳过（scanSkills 忽略读不到的东西）。
  join(process.env.DSH_CHECKOUT || '/opt/dsh', 'node_modules/@deepseek-ai/dsh-agent-preset/skills'),
]

/** 扫技能库：每个 SKILL.md 只取 frontmatter 的 description（长正文不读进注入）。 */
export function scanSkills(dirs = DEFAULT_SKILL_DIRS) {
  const out = []
  const seen = new Set()
  for (const dir of dirs) {
    let entries = []
    try {
      entries = readdirSync(dir)
    } catch {
      continue
    }
    for (const name of entries) {
      if (seen.has(name)) continue
      const docPath = join(dir, name, 'SKILL.md')
      let text
      try {
        if (!statSync(docPath).isFile()) continue
        text = readFileSync(docPath, 'utf8')
      } catch {
        continue
      }
      const m = text.match(/^description:\s*(.+)$/m)
      if (!m) continue
      const description = m[1].trim()
      if (!description) continue
      seen.add(name)
      out.push({ name, description, dir })
    }
  }
  return out
}

/** 只留 ≥2 字的实词 token（中文双字词/英文词）。
 *  单字（用/看/能/不）在长句里遍地都是，拿它们算重合度会推荐毫不相干的技能——
 *  「鲸歌有点太没用了，看能不能延伸什么新的东西」曾因此误推 dsh-go-plugin（2026-12-09 实测）。 */
function solidTokens(text) {
  return new Set([...tokenize(String(text || ''))].filter((t) => t.length >= 2))
}

/** 按任务词匹配技能：≥2 字实词的重合度，阈值默认 0.34。
 *  线索实词不足 2 个时不猜（短句让模型自己看清单）。返回 [{ name, description, score }]。 */
export function matchSkills(query, skills, { limit = 2, minScore = 0.34 } = {}) {
  const qset = solidTokens(query)
  if (qset.size < 2 || !Array.isArray(skills) || !skills.length) return []
  return skills
    .map((s) => {
      const bag = tokenize(`${s.name} ${s.description}`)
      let hit = 0
      for (const t of qset) if (bag.has(t)) hit += 1
      return { name: s.name, description: s.description, score: hit / qset.size }
    })
    .filter((s) => s.score >= minScore)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
}
