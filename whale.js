// 鲸歌（whale）— 记忆系统的「思考引擎」块（与 memory.js 忆潮、compress.js 沉沙平行）。
//
// 2026-12-13 收编后职责：
//   · 思考：whale_dream（梦游归纳，原忆潮工具，移入此处）+ whale_think（跨主题联想/矛盾哨兵/热点未探索，只读）
//   · 自学习：whale_learn（使用证据：哪些卡真被用上、哪些写完没被碰过）+ 按量自动思考（maybeThink）
//   · 能力包：whale_status/whale_pack/whale_use（v0 空壳，等新作用定夺）
// 数据域：$DSH_HOME/dsh-go/whale/（思考日志 think-log.jsonl 也在这）。
// 忆潮是强制中间层：鲸歌只读忆潮卡库；归纳落盘/写卡仍走忆潮的 whale_dream(dryRun:false) 与 tide_remember 确认流程。
import { join } from 'node:path'
import { WhaleStore, DEFAULT_DIR } from './lib/whale-pack.js'
import { createTools } from './lib/whale-tools.js'
import { maybeThink, THINK_DEFAULTS } from './lib/whale-trigger.js'

const countOr = (v, dflt) => (Number.isSafeInteger(v) && v >= 0 ? v : dflt)

export async function apply(ctx, config = {}, deps = {}) {
  const dir = typeof config?.dataDir === 'string' && config.dataDir.trim() ? config.dataDir.trim() : DEFAULT_DIR
  const store = new WhaleStore(dir)
  store.ensure()
  // 忆潮卡库由入口（index.js）装配后传入；没接上时思考工具会明确报错，不会假装有库。
  const memory = deps.memoryStore && typeof deps.memoryStore.all === 'function' ? deps.memoryStore : null
  const logPath = join(dir, 'think-log.jsonl')

  const defs = createTools({ store, dir, memory, logPath })
  for (const def of defs) ctx.effect(() => ctx.tools.register(def), `memory-system: whale ${def.name}`)

  // 按量自动思考（2026-12-13，原忆潮 autoDream 移入）：stream 攒够行数就扫描一轮，默认只演练。
  // 没有接上忆潮就不跑（没有卡库可看）；思考失败不影响对话。
  const thinkCfg = {
    enabled: config?.think?.enabled !== false,
    everyLines: Number.isSafeInteger(config?.think?.everyLines) && config.think.everyLines > 0 ? config.think.everyLines : THINK_DEFAULTS.everyLines,
    cooldownMs: countOr(config?.think?.cooldownMs, THINK_DEFAULTS.cooldownMs),
    dryRun: config?.think?.dryRun !== false,
    logPath,
  }
  let disposed = false
  ctx.effect(() => () => { disposed = true }, 'memory-system: whale dispose flag')
  ctx.on('session/event', (session, event) => {
    try {
      const type = event?.type || event?.kind
      if (type !== 'user/message' && type !== 'assistant/message') return
      if (!memory || !thinkCfg.enabled) return
      setImmediate(() => {
        if (disposed) return
        try {
          const r = maybeThink(memory, thinkCfg)
          if (r.ran) ctx.logger?.info?.(`[memory-system] whale 自动思考：归纳 ${r.wrote} 条，联想 ${r.associations?.length || 0} 对，热点 ${r.hotUnexplored?.length || 0} 个`)
        } catch {
          // 思考失败不能影响对话。
        }
      })
    } catch {
      // 事件处理失败不能影响对话。
    }
  })

  ctx.logger?.info?.(`[memory-system] whale ${defs.length} 工具就绪（思考引擎 + 能力包空壳）`)
}
