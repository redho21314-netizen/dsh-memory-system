/**
 * 鲸歌工具面：whale_status / whale_pack / whale_use（能力包·空壳）+ whale_dream / whale_think / whale_learn（思考引擎，2026-12-13 从忆潮移入）。
 *
 * 能力包工具只读写鲸歌自己的数据域；思考工具读忆潮卡库（只读），dream 落盘走忆潮 store 的确认流程。
 * 工具名不带渠道（鲸歌也守「内核不认识渠道」这条）。
 */
import { abilityKind, packSummary, runPipeline, validatePack } from './whale-pack.js'
import { thinkPass } from './whale-think.js'
import { learnReport } from './whale-learn.js'

/** pack 参数吃对象或 JSON 字符串两种形态（模型可能二选一），坏 JSON 明确报错。 */
function parsePackArg(pack) {
  if (pack && typeof pack === 'object') return { pack }
  if (typeof pack === 'string' && pack.trim()) {
    try { return { pack: JSON.parse(pack) } } catch { return { error: 'pack 不是合法 JSON' } }
  }
  return {}
}

const TEXT = (schema) => ({ schema, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 1) }] })
const OUT = TEXT({ type: 'object' })

export function createTools({ store, dir, memory = null, logPath = '' }) {
  const dreamTool = {
    name: 'whale_dream',
    description: '梦游整理（鲸歌·思考）：把最近同一主题的几件事归成一条 insight（保留来源、遇到矛盾并排放着），顺带做跨主题联想、矛盾哨兵、热点未探索，并把这一轮记进思考日志。默认只演练不写盘。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        dryRun: { type: 'boolean', description: 'true = 只看会写什么，不落盘。' },
        lookbackDays: { type: 'number', description: '往回看几天，默认 14。' },
      },
    },
    output: OUT,
    isConcurrencySafe: () => false,
    execute: async (args) => {
      if (!memory) return { ok: false, error: '鲸歌没接上忆潮卡库（memoryStore 缺失），这轮没法做梦。' }
      // 0 会被 || 改写成 14，负数会让窗口取反（2026-11-21 #5）。
      const days = Math.min(365, Math.max(1, Math.trunc(Number(args.lookbackDays) || 14)))
      const dryRun = args.dryRun !== false
      const dream = thinkPass(memory, { dryRun, lookbackDays: days, logPath, trigger: 'dream' })
      // 手动落盘要把 pending 清零、水位前移（2026-12-09）：状态属于忆潮（被思考的对象），照旧写 dream.state。
      if (!dryRun) {
        memory.setDreamState({
          line: memory.streamSize(),
          at: new Date().toISOString(),
          wrote: dream.wrote,
          pending: 0,
          dryRun: false,
          firstKey: memory.streamFirstKey?.() || '',
        })
      }
      return {
        ok: true,
        dryRun,
        wrote: dream.wrote,
        insights: dream.insights,
        skipped: dream.skipped,
        associations: dream.associations,
        conflictPairs: dream.conflictPairs,
        hotUnexplored: dream.hotUnexplored,
        // 润色提示 + 自动建卡信号（2026-12-09）：dream 的归纳是 clipItem 机械拼接，不是成品文案。
        polish: 'insight 的标题/正文是机械摘要（逐条 clipItem 拼的）；要顺一点的，用 tide_remember 改标题/正文再落盘，sourceIds/condition 别丢。',
        autoCardSignal: dream.wrote > 0
          ? `演练出 ${dream.wrote} 组可建卡（已过同族/孪生/体积闸）；可以 whale_dream({dryRun:false}) 直接固化，或逐条润色后用 tide_remember 落成更顺的卡。`
          : '这次没有新的可建卡组（同族已有归纳/孪生/原文太薄/预算装不下都挡掉了，skipped 里看原因）。',
        settleHint: '沉降候选归忆潮：tide_settle({action:"scan"}) 单独看，这轮只做思考。',
        logged: dream.logged,
      }
    },
  }

  const thinkTool = {
    name: 'whale_think',
    description: '鲸歌思考轮（只读）：跑一轮 dream 演练 + 跨主题联想 + 矛盾哨兵 + 热点未探索 + 思考日志；不写卡、不改库，只报告脑子里现在有什么可想的。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        lookbackDays: { type: 'number', description: '往回看几天，默认 14。' },
      },
    },
    output: OUT,
    isConcurrencySafe: () => true,
    execute: async (args) => {
      if (!memory) return { ok: false, error: '鲸歌没接上忆潮卡库（memoryStore 缺失）。' }
      const days = Math.min(365, Math.max(1, Math.trunc(Number(args.lookbackDays) || 14)))
      const r = thinkPass(memory, { dryRun: true, lookbackDays: days, logPath, trigger: 'think' })
      return {
        ok: true,
        mode: '只读思考（dryRun，不写卡）',
        scanned: r.scanned,
        associations: r.associations,
        conflictPairs: r.conflictPairs,
        hotUnexplored: r.hotUnexplored,
        dreamPreview: { wrote: r.wrote, insights: r.insights, skipped: r.skipped.slice(0, 8) },
        logged: r.logged,
        hint: '要把可建卡的归纳落盘：whale_dream({dryRun:false})。联想/矛盾只是线索，落卡走 tide_remember。',
      }
    },
  }

  const learnTool = {
    name: 'whale_learn',
    description: '鲸歌自学习报告（只读）：哪些卡真被用上了（trace 的 use 证据）、哪些写完一直没被碰过（污染候选）、哪些说法在打架。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        windowDays: { type: 'number', description: '看最近几天的使用；默认 7。' },
      },
    },
    output: OUT,
    isConcurrencySafe: () => true,
    execute: async (args) => {
      if (!memory) return { ok: false, error: '鲸歌没接上忆潮卡库（memoryStore 缺失）。' }
      const days = Math.min(90, Math.max(1, Math.trunc(Number(args.windowDays) || 7)))
      return { ...learnReport(memory, { windowDays: days }), hint: '污染候选别急着删：先用 tide_recall 看原文判断；确实没用的走 tide_remember 冲突/接替或 tide_settle 沉降。' }
    },
  }

  return [
    dreamTool,
    thinkTool,
    learnTool,
    {
      name: 'whale_status',
      description: '鲸歌技能包状态：装了哪些包、每个包多少能力、启用几条、数据目录在哪。',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: OUT,
      isConcurrencySafe: () => true,
      execute: async () => {
        const packs = store.list()
        let abilities = 0
        let enabled = 0
        const list = packs.map(({ pack, entry, rows }) => {
          abilities += rows.length
          enabled += rows.filter((a) => a.enabled).length
          return { ...packSummary(pack, entry), enabledAbilities: rows.filter((a) => a.enabled).length }
        })
        return { ok: true, dir, packs: packs.length, abilities, enabled, list }
      },
    },
    {
      name: 'whale_pack',
      description: '鲸歌技能包管理：list（默认）/ validate / install / uninstall / enable / disable。包格式 surfcore.kernel-extension/1（SurfCore 基线 + kind=engine 扩展）。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['list', 'validate', 'install', 'uninstall', 'enable', 'disable'], description: '要做的操作；缺省 list。' },
          id: { type: 'string', description: '包 id（如 whale.core）。uninstall/enable/disable 必填。' },
          ability: { type: 'string', description: '能力 id（如 whale.text.clean）；省略=整包。' },
          pack: { type: 'object', additionalProperties: true, description: '完整包对象（install/validate 用）。' },
        },
        required: ['action'],
      },
      output: OUT,
      execute: async (args) => {
        const action = String(args?.action || 'list')
        if (action === 'list') {
          const packs = store.list()
          return {
            ok: true,
            packs: packs.length,
            list: packs.map(({ pack, entry, rows }) => ({
              ...packSummary(pack, entry),
              enabledAbilities: rows.filter((a) => a.enabled).length,
              entries: rows.map((a) => ({ id: a.id, name: a.name, kind: abilityKind(a) || 'unknown', enabled: a.enabled })),
            })),
          }
        }
        if (action === 'validate' || action === 'install') {
          const rawPack = parsePackArg(args?.pack)
          if (rawPack.error) return { ok: false, error: rawPack.error }
          if (!rawPack.pack) return { ok: false, error: `${action} 需要 pack 对象（或 JSON 字符串）` }
          if (action === 'validate') {
            const r = validatePack(rawPack.pack)
            return r.ok ? { ok: true, id: r.pack.id, abilities: r.pack.abilities.length } : { ok: false, errors: r.errors }
          }
          return store.install(rawPack.pack)
        }
        if (action === 'uninstall') {
          if (!args?.id) return { ok: false, error: 'uninstall 需要 id' }
          return store.uninstall(String(args.id))
        }
        if (action === 'enable' || action === 'disable') {
          if (!args?.id) return { ok: false, error: `${action} 需要 id` }
          return store.setEnabled(String(args.id), args?.ability ? String(args.ability) : '', action === 'enable')
        }
        return { ok: false, error: `未知操作: ${action}` }
      },
    },
    {
      name: 'whale_use',
      description: '执行鲸歌能力：pipeline 类本地执行并返回结果；engine 类返回引擎技能调用蓝图（随后自行用 Skill 工具加载该技能）；未启用的能力拒绝。wasm 类 v0 只登记不执行。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', description: '能力 id（如 whale.text.count）。' },
          input: { type: 'string', description: 'pipeline 能力的输入字符串。' },
        },
        required: ['id'],
      },
      output: OUT,
      isConcurrencySafe: () => true,
      execute: async (args) => {
        const id = String(args?.id || '')
        for (const { pack, rows } of store.list()) {
          const ability = rows.find((a) => a.id === id)
          if (!ability) continue
          if (!ability.enabled) return { ok: false, error: `能力 ${id} 未启用（包 ${pack.id}）` }
          const kind = abilityKind(ability)
          if (kind === 'pipeline') {
            const r = runPipeline(args?.input, ability.steps)
            return r.ok ? { ok: true, id, pack: pack.id, kind, type: r.type, value: r.value } : { ok: false, id, pack: pack.id, error: r.error }
          }
          if (kind === 'engine') {
            return {
              ok: true,
              id,
              pack: pack.id,
              kind,
              target: ability.target,
              tool: 'skill',
              toolArgs: { name: ability.target },
              hint: `鲸歌只登记与把关，不执行技能本身；用 skill 工具加载 ${ability.target}（args: ${JSON.stringify({ name: ability.target })}）。`,
            }
          }
          return { ok: false, id, pack: pack.id, error: `能力 ${id} 是 ${kind || '未知'} 类型，v0 不执行` }
        }
        return { ok: false, error: `没有能力 ${id}` }
      },
    },
  ]
}
