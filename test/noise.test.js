// 写入侧噪声闸回归（2026-12-09）：goal_round / goal_complete / 引擎 checkpoint 摘要
// 都不是「主人说的话」，不能进因果链和原话流水（11-24 实测 leak 了 checkpoint，12-09 补 goal 两类）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isHostNoise, stripHostNoise } from '../memory.js'

test('整条噪声：goal_round / goal_complete / checkpoint / 运行时上下文', () => {
  assert.equal(isHostNoise('<goal_round>\nObjective: "..."'), true)
  assert.equal(isHostNoise('<goal_complete>\nObjective: "..."'), true)
  assert.equal(isHostNoise('This is an automatically generated checkpoint condensing an earlier span'), true)
  assert.equal(isHostNoise('Current runtime context. This snapshot supersedes earlier'), true)
  assert.equal(isHostNoise('  正常的一句话  '), false)
})

test('混在消息中间的噪声行按行剥掉', () => {
  const raw = ['先说正事：看下这个', '<goal_round> Objective: "x"', 'Time sampled while preparing turn 12', '最后一句'].join('\n')
  const out = stripHostNoise(raw)
  assert.ok(!out.includes('<goal_round>'), 'goal_round 行剥掉')
  assert.ok(!out.includes('Time sampled'), 'Time sampled 行剥掉')
  assert.ok(out.includes('先说正事'), '正文保留')
  assert.ok(out.includes('最后一句'), '正文保留')
})

test('goal 块是整条消息时由 isHostNoise 拦下，不会走到按行剥', () => {
  // 宿主注入的 goal_round 是整条 user/message（首行就是 <goal_round>），
  // memory.js 在写链/流前用 isHostNoise 直接 return；stripHostNoise 只处理「混在中间」的行。
  assert.equal(isHostNoise('<goal_round>\nObjective: "..."'), true)
  assert.equal(isHostNoise('随便一句\n<goal_round> Objective: "x"'), false, '混在中间不是整条噪声')
})
