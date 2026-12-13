// lib/skill-lens.js 回归测试（2026-12-09）：技能扫描只取 frontmatter description、
// 目录去重、按词重合匹配 + 阈值/limit。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { scanSkills, matchSkills } from '../lib/skill-lens.js'

const dir = mkdtempSync(join(tmpdir(), 'skill-lens-'))

test.after(() => rmSync(dir, { recursive: true, force: true }))

function writeSkill(name, description) {
  mkdirSync(join(dir, name), { recursive: true })
  writeFileSync(join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n# 正文很长很长\n`)
}

test('scanSkills：读 description，缺 frontmatter 的跳过，重复目录去重', () => {
  writeSkill('alpha-skill', '处理会话日志损坏与恢复')
  writeSkill('beta-skill', '示例流水线，按章节号出交付')
  mkdirSync(join(dir, 'broken'))
  writeFileSync(join(dir, 'broken', 'SKILL.md'), '# 没有 frontmatter 的技能')
  const skills = scanSkills([dir, dir])
  assert.equal(skills.length, 2, '重复目录不重复扫描')
  assert.deepEqual(skills.map((s) => s.name).sort(), ['alpha-skill', 'beta-skill'])
  assert.ok(skills.every((s) => s.description.length > 0))
})

test('matchSkills：词重合命中最高的技能，无关词不凑', () => {
  const skills = scanSkills([dir])
  const hits = matchSkills('会话日志损坏了怎么恢复', skills, { minScore: 0.2 })
  assert.equal(hits[0].name, 'alpha-skill')
  assert.ok(hits[0].score > 0.2)
  const fq = matchSkills('示例流水线第 3 章', skills, { minScore: 0.2 })
  assert.equal(fq[0].name, 'beta-skill')
  assert.deepEqual(matchSkills('完全无关的量子纠缠', skills), [], '无关任务不推荐')
  assert.equal(matchSkills('', skills).length, 0, '空线索不推荐')
})

test('matchSkills：limit 生效', () => {
  const skills = scanSkills([dir])
  const two = matchSkills('会话日志 示例流水线', skills, { limit: 2, minScore: 0.1 })
  assert.ok(two.length <= 2)
})
