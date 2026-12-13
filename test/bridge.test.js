// 区块间桥（沉沙→忆潮）回归：拆词匹配 + digest/摘要双源 + limit。
// 2026-11-29 红测试背景：整句 cue 当子串，'bili 代理进程' 永远命不中摘要里的 'bili'。
import { foldCueWords, matchFolds } from '../lib/bridge.js'

const fail = []
const assert = (ok, msg) => { if (!ok) fail.push(msg) }

// 拆词：整句 + 词段都进集合
const w = foldCueWords(['bili 代理进程'])
assert(w.includes('bili'), '拆词应含 bili')
assert(w.includes('代理进程'), '拆词应含 代理进程')
assert(w.length >= 2, '拆词应至少含整句与一个词段')
assert(foldCueWords(['单句无空格']).length === 1, '无空格整句应只保留整句')
assert(foldCueWords([]).length === 0 && foldCueWords(null).length === 0, '空入参应空出')

// 匹配：digest 优先，summary 其次
const digest = ['无关行', '今天代理进程清退完成']
const live = [
  { id: 'f1', at: 'T1', summary: '关于 bili 的历史折叠', cards: ['c4yg', 'abcd'] },
  { id: 'f2', at: 'T2', summary: '完全无关的折叠' },
]
const h1 = matchFolds(['bili'], [], live, { limit: 3 })
assert(h1.length === 1 && h1[0].id === 'f1', `摘要应对 bili 命中：${JSON.stringify(h1)}`)
const h2 = matchFolds(['代理'], digest, live, { limit: 3 })
assert(h2.length === 1 && h2[0].source.includes('digest'), `digest 应命中：${JSON.stringify(h2)}`)
// 大小写不敏感
assert(matchFolds(['BILI'], [], live).length === 1, '匹配应大小写不敏感')
// limit 生效
const many = matchFolds(['叠'], ['折叠一', '折叠二', '折叠三', '折叠四'], [], { limit: 2 })
assert(many.length === 2, `limit 应生效：${many.length}`)
// 空词不命中任何东西
assert(matchFolds([], digest, live).length === 0, '空词应零命中')
// 摘要→卡：命中项带折叠记录里的关联卡（digest 用调用方传的 cards）
assert(h1[0].cards?.[0] === 'c4yg', `命中项应带 f1.cards：${JSON.stringify(h1[0])}`)
const h3 = matchFolds(['代理'], digest, [], { digestCards: ['c4yg'] })
assert(h3[0].cards?.[0] === 'c4yg', 'digest 命中应带 digestCards')
assert(matchFolds(['bili'], [], [{ id: 'f9', summary: 'bili 折叠' }])[0].cards?.length === 0, '无 cards 的 fold 应给空数组')
// 去重：digest 里两行都命中同一句也不重复报
const dup = matchFolds(['bash'], ['本鲸：[调 bash]', '本鲸：[调 bash]'], [], { limit: 5 })
assert(dup.length === 1, `重复 digest 行应去重：${JSON.stringify(dup)}`)

if (fail.length) { console.error('FAIL:'); for (const m of fail) console.error(' -', m); process.exitCode = 1 } else console.log('PASS bridge.test 全部通过（拆词/digest/大小写/limit/空入参）')
