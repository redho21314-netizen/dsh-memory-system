// 按量思考：不等定时器，stream 每新增 N 行就整理一次（原 lib/autodream.js，2026-12-13 移入鲸歌）。
// 为什么按量：闲不闲跟「攒了多少事」没关系，攒够 20 句话就是该想一次的时候。
// 冷启动保护：第一次跑只在没想过时补一次，不追着历史把 900 多行一次全想完。
// 默认只演练（模型掌决策）：自动扫描只记账不落盘，写卡要模型 whale_dream 确认。
import { thinkPass } from './whale-think.js'

export const THINK_DEFAULTS = {
  everyLines: 20,          // stream 新增这么多行就想一次
  cooldownMs: 60 * 60_000, // 一小时最多想一次（防止一句话一句话地连刷）
  dryRun: true,            // 2026-11-29 主人定：自动只扫描，写不写由模型确认
}

/**
 * 到点了就想一轮。返回 { ran, ... }，调用方只负责打日志。
 * 不抛异常：思考失败不能影响对话。
 */
export function maybeThink(store, opts = {}, now = Date.now()) {
  const cfg = { ...THINK_DEFAULTS, ...opts }
  try {
    const total = store.streamSize()
    const st = store.dreamState()
    // stream.jsonl 被删/重建（README 教用户删原话的隐私操作）后行数水位失效。
    // 判据两条，任一成立就基线归零，否则自动思考会停摆（2026-11-21 B6）：
    //   ① 现在比上次想时还少；② 第一行不是上次想时那一行了（比首行摘要，不看时钟先后）。
    const firstKey = store.streamFirstKey?.() || ''
    const reset = total < (Number(st?.line) || 0) || Boolean(st?.firstKey && firstKey && st.firstKey !== firstKey)
    const last = reset ? 0 : (Number(st?.line) || 0)
    const fresh = total - last
    if (fresh < cfg.everyLines) return { ran: false, reason: 'below-threshold', fresh, total, last }
    const lastAt = st?.at ? Date.parse(st.at) : 0
    // 时间戳落在未来（手动改时间/NTP 回拨）时不进冷却：否则要一直等到那个「未来」才肯再想（2026-11-21 #32）。
    const lastAtUsable = Number.isFinite(lastAt) && lastAt > 0 && lastAt <= now + 60_000
    if (lastAtUsable && now - lastAt < cfg.cooldownMs) {
      return { ran: false, reason: 'cooldown', fresh, total, last, waitMs: cfg.cooldownMs - (now - lastAt) }
    }
    const result = thinkPass(store, { dryRun: cfg.dryRun, logPath: cfg.logPath, trigger: 'auto' })
    // 先想再记账：想崩了就把记忆点留着，下次还会重来，不会「以为想过了」。
    // dryRun 时把「会写几条」记成 pending（忆潮的【待落盘】提醒会读它）。
    const pending = cfg.dryRun ? result.wrote : 0
    store.setDreamState({ line: total, at: new Date(now).toISOString(), wrote: cfg.dryRun ? 0 : result.wrote, pending, dryRun: cfg.dryRun, firstKey })
    return { ran: true, fresh, total, ...result }
  } catch (err) {
    return { ran: false, reason: 'error', error: String(err?.message || err) }
  }
}
