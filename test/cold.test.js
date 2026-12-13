// lib/cold.js 的独立回归测试：临时目录造冷库，覆盖分块写入/增量水位/召回/精读/沉降/捞回/重启。
import { test, after } from 'node:test'
import assert from 'node:assert'
import { mkdtempSync, rmSync, appendFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { createCold } from '../lib/cold.js'

const base = mkdtempSync(join(tmpdir(), 'cold-test-'))
// 每个用例一个独立库目录：段 id 在用例间不会互相污染。
const make = (name) => createCold({ fs, path, crypto, root: join(base, name), log: () => {} })
const iso = () => new Date().toISOString()
const mkMsgs = (n, prefix = '消息') => Array.from({ length: n }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `${prefix}${i} 内容` }))

after(() => rmSync(base, { recursive: true, force: true }))

test('appendFold 增量：首写一块，尾巴补新块，重复内容不重写', () => {
  const cold = make('t-incremental')
  const msgs = mkMsgs(5)
  const saved = cold.appendFold({ id: 'f-seg1' }, msgs, 0)
  assert.equal(saved.length, 1, '5 条小消息应合成 1 块')
  assert.equal(saved[0].seg, 'f-seg1')
  assert.equal(saved[0].from, 0)
  assert.equal(saved[0].msgs, 5)
  assert.equal(saved[0].archived, false)

  const grown = [...msgs, { role: 'assistant', content: '新尾巴' }]
  const saved2 = cold.appendFold({ id: 'f-seg1' }, grown, 5)
  assert.equal(saved2.length, 1, '增量只写新尾巴')
  assert.equal(saved2[0].from, 5)
  assert.equal(saved2[0].msgs, 1)

  const again = cold.appendFold({ id: 'f-seg1' }, grown, 5)
  assert.equal(again.length, 0, '同内容再来一次应被内容 hash 去重')

  assert.equal(cold.foldWater('f-seg1'), 6)
  assert.equal(cold.foldWater('f-none'), 0)
})

test('appendTool 按条数切块，searchTool 全块可查', () => {
  const cold = make('t-tool')
  const recs = Array.from({ length: 250 }, (_, i) => ({
    h: String(i).padStart(12, '0'),
    at: iso(),
    chars: 20,
    text: `工具结果${i} code=XYZ${i}`,
  }))
  const blocks = cold.appendTool(recs)
  assert.equal(blocks.length, 2, '250 条应切成 200+50 两块')
  assert.equal(blocks[0].lines, 200)
  assert.equal(blocks[1].lines, 50)

  const hit = cold.searchTool(['工具结果17 code'], 5)
  assert.equal(hit.length, 1)
  assert.equal(hit[0].h, '000000000017')
  assert.match(hit[0].snippet, /XYZ17/)
  assert.equal(hit[0].archived, false)

  // 词在第二块（index 210）也能查到——旧实现只读尾窗会漏。
  const late = cold.searchTool(['工具结果210'], 5)
  assert.equal(late.length, 1)
  assert.equal(late[0].h, '000000000210')
})

test('searchFold 命中/未命中/同段去重，readFoldSeg 可精读全文', () => {
  const cold = make('t-fold')
  const msgs = mkMsgs(5)
  cold.appendFold({ id: 'f-seg1' }, msgs, 0)
  cold.appendFold({ id: 'f-seg2' }, mkMsgs(3, '另一段'), 0)

  const hit = cold.searchFold(['消息3'], 5)
  assert.equal(hit.length, 1)
  assert.equal(hit[0].seg, 'f-seg1')
  assert.match(hit[0].snippet, /消息3/)

  assert.equal(cold.searchFold(['不存在的词'], 5).length, 0)

  const expectText = msgs.map((m) => `${m.role}: ${m.content}`).join('\n')
  const full = cold.readFoldSeg('f-seg1')
  assert.equal(full.chunks, 1)
  assert.equal(full.chars, expectText.length)
  assert.match(full.text, /消息4 内容/)
})

test('超长消息按字符上限分块，单条超长独占一块', () => {
  const cold = make('t-big')
  const big = (tag) => ({ role: 'user', content: `${tag}` + 'x'.repeat(1_500_000) })
  const msgs = [big('A'), big('B'), big('C')]
  const saved = cold.appendFold({ id: 'f-big' }, msgs, 0)
  assert.equal(saved.length, 3, '1.5MB × 3 应按 2MB 上限切成 3 块')
  for (const r of saved) assert.ok(r.chars > 1_400_000 && r.chars <= 2_000_100, `块大小应在 2MB 内：${r.chars}`)

  const full = cold.readFoldSeg('f-big')
  assert.equal(full.chunks, 3)
  assert.ok(full.text.includes('A') && full.text.includes('B') && full.text.includes('C'))
})

test('沉降/捞回：块移进 archive 后召回仍命中并标 archived，restore 回活跃库', () => {
  const cold = make('t-settle')
  cold.appendFold({ id: 'f-seg1' }, mkMsgs(5), 0)
  cold.appendTool([{ h: 'aaaaaaaaaaaa', at: iso(), chars: 5, text: '沉降目标 tool-secret' }])

  const moved = cold.settle('fold', new Set(['f-seg1']))
  assert.equal(moved.chunks, 1)
  const toolMoved = cold.settle('tool', new Set(['aaaaaaaaaaaa']))
  assert.equal(toolMoved.chunks, 1)

  const hit = cold.searchFold(['消息2'], 5)
  assert.equal(hit.length, 1)
  assert.equal(hit[0].archived, true, '沉降后召回应标 archived')
  const thit = cold.searchTool(['tool-secret'], 5)
  assert.equal(thit.length, 1)
  assert.equal(thit[0].archived, true)

  assert.equal(cold.status().fold.archivedChunks, 1)
  assert.equal(cold.status().tool.archivedChunks, 1)
  assert.equal(readdirSync(join(base, 't-settle', 'archive', 'fold')).length, 1, 'archive/fold 下应有块文件')

  const back = cold.restore('fold', new Set(['f-seg1']))
  assert.equal(back.chunks, 1)
  assert.equal(cold.searchFold(['消息2'], 5)[0].archived, false)
  assert.equal(cold.status().fold.archivedChunks, 0)
})

test('重启：新实例读索引，块与水位都在，坏索引行不拖死整库', () => {
  const dir = join(base, 't-restart')
  const first = createCold({ fs, path, crypto, root: dir, log: () => {} })
  first.appendFold({ id: 'f-seg1' }, mkMsgs(3), 0)
  first.appendTool([{ h: 'bbbbbbbbbbbb', at: iso(), chars: 3, text: '重启测试' }])
  appendFileSync(join(dir, 'fold', 'index.jsonl'), '{"kind":"fold","f":"坏行\n')

  const cold = createCold({ fs, path, crypto, root: dir, log: () => {} })
  cold.loadIndex()
  assert.equal(cold.status().fold.chunks, 1)
  assert.equal(cold.status().tool.chunks, 1)
  assert.equal(cold.foldWater('f-seg1'), 3)
  assert.equal(cold.searchFold(['消息1'], 5).length, 1)
  assert.equal(cold.searchTool(['重启测试'], 5).length, 1)
})

test('迁移块覆盖后 rebuild 不重复写（区间覆盖防重）', () => {
  const cold = make('t-cover')
  // 模拟迁移：raw 块 from=0 msgs=3
  cold.appendFoldRaw({ id: 'f-old', at: iso(), from: 0, msgs: 3, text: 'user: a\nassistant: b\nuser: c' })
  // 宿主重建列表变短触发 rebuild：from=0、列表 2 条 → 已被迁移块 [0,3) 覆盖 → 不写
  const saved = cold.appendFold({ id: 'f-old' }, [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }], 0)
  assert.equal(saved.length, 0, 'rebuild 已被迁移块覆盖，不应重复落盘')
  // 正常增量（水位 3 之后）照写
  const grown = [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }, { role: 'user', content: 'd' }]
  const grow = cold.appendFold({ id: 'f-old' }, grown, 3)
  assert.equal(grow.length, 1)
  assert.equal(grow[0].from, 3)
  assert.equal(grow[0].msgs, 1)
})

test('raw 迁移块与运行时块互相覆盖时不重复写', () => {
  const cold = make('t-cover-raw')
  // 运行时先写 [0, 2)
  cold.appendFold({ id: 'f-r' }, [{ role: 'user', content: 'x' }, { role: 'assistant', content: 'y' }], 0)
  // 迁移行覆盖同一区间 → 跳过
  const raw = cold.appendFoldRaw({ id: 'f-r', at: iso(), from: 0, msgs: 2, text: 'user: x\nassistant: y' })
  assert.equal(raw.length, 0, '运行时块已覆盖，raw 不应重复写')
  // 反向：raw 先写 [5, 7)，运行时同区间 → 跳过
  cold.appendFoldRaw({ id: 'f-r2', at: iso(), from: 5, msgs: 2, text: 'user: m\nassistant: n' })
  const run = cold.appendFold({ id: 'f-r2' }, Array.from({ length: 7 }, (_, i) => ({ role: 'user', content: `m${i}` })), 5)
  assert.equal(run.length, 0, 'raw 块已覆盖，运行时不应重复写')
})

test('可配置块上限：chunkChars 传小值切多块，脏值回落默认', () => {
  const cold = createCold({ fs, path, crypto, root: join(base, 't-config'), log: () => {}, chunkChars: 300 * 1024, chunkMsgs: 100 })
  const msgs = Array.from({ length: 4 }, (_, i) => ({ role: 'user', content: 'x'.repeat(100 * 1024) + i }))
  const saved = cold.appendFold({ id: 'f-cfg' }, msgs, 0)
  assert.ok(saved.length >= 2, '300KB 上限下 400KB 内容应切多块')
  // 脏值回落默认（不崩）
  const dirty = createCold({ fs, path, crypto, root: join(base, 't-config-dirty'), log: () => {}, chunkChars: 'huge', chunkMsgs: -5, maxChunks: 0 })
  const d = dirty.appendFold({ id: 'f-dirty' }, [{ role: 'user', content: 'ok' }], 0)
  assert.equal(d.length, 1)
})

test('settleMeta 聚合块元数据（fold 按段、tool 按 h）', () => {
  const cold = make('t-meta')
  cold.appendFold({ id: 'f-a' }, mkMsgs(3), 0)
  cold.appendFold({ id: 'f-a' }, mkMsgs(5), 3)
  cold.appendTool([{ h: 'cccccccccccc', at: iso(), chars: 3, text: 'meta' }])

  const meta = cold.settleMeta()
  const fold = meta.find((m) => m.kind === 'fold' && m.id === 'f-a')
  assert.ok(fold, 'f-a 应出现在沉降元数据里')
  assert.equal(fold.chunks, 2)
  assert.equal(fold.chars, cold.readFoldSeg('f-a').chars)
  assert.ok(meta.some((m) => m.kind === 'tool' && m.id === 'cccccccccccc'))
})
