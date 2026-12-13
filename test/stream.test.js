// lib/stream.js 回归测试（2026-12-09）：原话流水落盘行号、时间窗/角色/会话过滤、
// 解析缓存失效、streamSize 数行、首行身份。
// 用临时目录造一个最小 store（只带 dir），不碰真引擎。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const dir = mkdtempSync(join(tmpdir(), 'stream-test-'))
const { appendStream, searchStream, listStreamWindow, loadRows, streamSize, streamFirstKey, streamFirstAt } = await import('../lib/stream.js')

const store = { dir }
const now = Date.now()
const day = 86_400_000
const iso = (ms) => new Date(ms).toISOString()

test.after(() => rmSync(dir, { recursive: true, force: true }))

test('落行与行号：空话不落，行号从 1 递增，字段原样保存', () => {
  assert.equal(appendStream(store, { text: '   ' }), 0, '空话不落')
  assert.equal(appendStream(store, { role: 'owner', text: '第一句：买了苹果', at: now - 3 * day, sessionId: 'sid-A' }), 1)
  assert.equal(appendStream(store, { role: 'self', text: '第二句：苹果好吃', at: now - 2 * day, sessionId: 'sid-A' }), 2)
  assert.equal(appendStream(store, { role: 'owner', text: '第三句：橙子不错', at: now - 1 * day, sessionId: 'sid-B' }), 3)
  const rows = loadRows(store)
  assert.equal(rows.length, 3)
  assert.equal(rows[0].n, 1)
  assert.equal(rows[0].role, 'owner')
  assert.equal(rows[0].sid, 'sid-A')
})

test('streamSize 数行，append 后缓存自然失效', () => {
  assert.equal(streamSize(store), 3)
  assert.equal(loadRows(store).length, 3, '先读一次把缓存填上')
  appendStream(store, { role: 'owner', text: '第四句：缓存失效验证', at: now })
  assert.equal(streamSize(store), 4)
  assert.equal(loadRows(store).length, 4, '追加后重新解析')
})

test('首行身份：时间可解析，key 稳定', () => {
  assert.equal(streamFirstAt(store), now - 3 * day)
  const k1 = streamFirstKey(store)
  assert.ok(k1.length > 0)
  assert.equal(streamFirstKey(store), k1, '同一文件 key 稳定')
})

test('searchStream：关键词命中按新→旧排，role/since/until/session 过滤', () => {
  const hits = searchStream(store, '苹果', { limit: 10 })
  assert.equal(hits.length, 2, '命中两句含苹果的')
  assert.equal(hits[0].no, 2, '同分时新的在前')
  assert.ok(hits.every((h) => h.excerpt.includes('苹果')))

  const selfOnly = searchStream(store, '苹果', { role: 'self' })
  assert.deepEqual(selfOnly.map((h) => h.no), [2], 'role 过滤')

  const recent = searchStream(store, '苹果', { since: now - 2.5 * day })
  assert.deepEqual(recent.map((h) => h.no).sort(), [2], 'since 过滤（3 天前的排除）')

  const old = searchStream(store, '苹果', { until: now - 2.5 * day })
  assert.deepEqual(old.map((h) => h.no), [1], 'until 过滤')

  const sidB = searchStream(store, '橙子', { sid: 'sid-B' })
  assert.equal(sidB.length, 1)
  assert.equal(sidB[0].no, 3, 'session 过滤')

  const sidWarm = searchStream(store, '苹果', { sid: 'sid-B' })
  assert.equal(sidWarm.length, 0, '别的会话里没有这句')
})

test('listStreamWindow：按时间窗列原话，新的在前', () => {
  const win = listStreamWindow(store, { since: now - 2.5 * day })
  assert.deepEqual(win.map((x) => x.no), [4, 3, 2], '窗口内倒序（第 4 句今天）')

  const dayOnly = listStreamWindow(store, { since: now - 2 * day, until: now - 1 * day })
  assert.deepEqual(dayOnly.map((x) => x.no).sort(), [2, 3])

  const none = listStreamWindow(store, { since: now + day })
  assert.equal(none.length, 0)
})

test('session 过滤兼容 session- 前缀：裸 id 也能命中（2026-12-09）', () => {
  // 真实落盘 sid 形如 session-<uuid>，工具/面板传的是裸 id 前几位
  appendStream(store, { role: 'owner', text: '前缀会话验证：鲸歌', at: now + 1, sessionId: 'session-abcdef12-3456' })
  assert.equal(searchStream(store, '鲸歌', { sid: 'abcdef12' }).length, 1, '裸 id 命中')
  assert.equal(searchStream(store, '鲸歌', { sid: 'session-abc' }).length, 1, '带前缀也行')
  assert.equal(searchStream(store, '鲸歌', { sid: 'zzz' }).length, 0, '不相关的不命中')
  assert.equal(listStreamWindow(store, { sid: 'abcdef12' }).length, 1, '窗口列原话同样兼容')
})

test('空 cue / 无命中：返回空数组不崩', () => {
  assert.deepEqual(searchStream(store, '  '), [])
  assert.deepEqual(searchStream(store, 'zzqxjkk'), [])
})
