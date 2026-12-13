/**
 * 鲸歌（whale）—— 技能包：加载 / 校验 / 启停 / 执行（v0；并入 dsh-memory-system 后为空壳）。
 *
 * 包格式以 SurfCore 的 surfcore.kernel-extension/1 为基线（能力包 = 纯数据，不执行作者代码）：
 *   { schema, id, name, version?, provider?, description?, abilities: [...], ui?: [] }
 *   能力 = { id, name, desc?, defaultEnabled?, steps }                 —— pipeline，鲸歌本地执行
 *        | { id, name, desc?, defaultEnabled?, wasm }                  —— 隔离执行，v0 只校验不跑
 *        | { id, name, desc?, defaultEnabled?, kind: "engine", target } —— 引擎技能目录，执行交给引擎
 *
 * SurfCore 的校验器不检查额外字段，kind/target 属于鲸歌的扩展字段；不带扩展字段的
 * SurfCore 包也能装进来，只是 pipeline 类才会真执行。
 *
 * 数据域独立于忆潮/沉沙（$DSH_HOME/dsh-go/whale/）：
 *   packs/<packId>.json   已安装的包（原样保存）
 *   registry.json         安装记录 + 运行时启停覆盖（defaultEnabled 只作缺省）
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'

export const PACK_SCHEMA = 'surfcore.kernel-extension/1'
export const DEFAULT_DIR = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'dsh-go', 'whale')

const ID_RE = /^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$/
const MAX_ID_LEN = 100
const MAX_ABILITIES = 128
const MAX_STEPS = 32
const MAX_INPUT = 400_000
// 与 SurfCore kernel/abilities/catalog.js 的 validPipeline 同一套操作。
const PIPELINE_OPS = new Set(['trim', 'lower', 'upper', 'normalize', 'lines', 'unique', 'join', 'count'])

export function isSafeId(id, { max = MAX_ID_LEN } = {}) {
  return typeof id === 'string' && id.length > 0 && id.length <= max && ID_RE.test(id)
}

/** 能力类型：pipeline / wasm / engine；认不出来返回 null。 */
export function abilityKind(ability) {
  if (!ability || typeof ability !== 'object') return null
  const kinds = []
  if (Array.isArray(ability.steps) && ability.steps.length > 0) kinds.push('pipeline')
  if (typeof ability.wasm === 'string' && ability.wasm.trim()) kinds.push('wasm')
  if (ability.kind === 'engine' && typeof ability.target === 'string' && ability.target.trim()) kinds.push('engine')
  return kinds.length === 1 ? kinds[0] : null
}

/** 只做静态检查：操作名、参数形式、count 的位置。状态机在 runPipeline 里把关。 */
export function validateSteps(steps) {
  const errors = []
  if (!Array.isArray(steps) || steps.length === 0) return ['steps 必须是非空数组']
  if (steps.length > MAX_STEPS) errors.push(`steps 超过 ${MAX_STEPS} 步`)
  for (let i = 0; i < steps.length; i++) {
    const raw = steps[i]
    if (typeof raw !== 'string' || !raw.trim()) { errors.push(`第 ${i + 1} 步为空`); continue }
    const m = /^([a-z]+)(?::([\s\S]*))?$/.exec(raw.trim())
    if (!m) { errors.push(`第 ${i + 1} 步格式不对: ${raw}`); continue }
    const [, op, arg] = m
    if (!PIPELINE_OPS.has(op)) errors.push(`第 ${i + 1} 步未知操作: ${op}`)
    else if (op !== 'join' && arg !== undefined) errors.push(`第 ${i + 1} 步 ${op} 不接受参数`)
    if (op === 'count' && i !== steps.length - 1) errors.push(`count 必须是最后一步（第 ${i + 1} 步）`)
  }
  return errors
}

/** 执行 pipeline（纯函数）：输入 string，返回 { ok, value, type } 或 { ok:false, error }。 */
export function runPipeline(input, steps) {
  if (typeof input !== 'string') return { ok: false, error: '输入必须是字符串' }
  if (input.length > MAX_INPUT) return { ok: false, error: `输入超过 ${MAX_INPUT} 字符` }
  const staticErrors = validateSteps(steps)
  if (staticErrors.length) return { ok: false, error: staticErrors.join('；') }

  let state = 'text'
  let value = input
  for (let i = 0; i < steps.length; i++) {
    const m = /^([a-z]+)(?::([\s\S]*))?$/.exec(String(steps[i]).trim())
    const op = m[1]
    const arg = m[2]
    const at = `第 ${i + 1} 步`
    if (state === 'number') return { ok: false, error: `${at}：count 之后不能再操作` }
    if (state === 'text') {
      if (op === 'trim') value = value.trim()
      else if (op === 'lower') value = value.toLowerCase()
      else if (op === 'upper') value = value.toUpperCase()
      else if (op === 'normalize') {
        // 行结构保留，行首尾空白去掉，行内连续空白压成一个。
        value = value.split(/\r?\n/).map((line) => line.replace(/[ \t]+/g, ' ').trim()).join('\n')
      } else if (op === 'lines') { state = 'list'; value = value.split(/\r?\n/) }
      else if (op === 'unique') {
        // text 上的 unique 语义 = 「行去重」：空行不算内容，直接丢掉（行级 unique 才会保留空串）。
        state = 'list'
        value = [...new Set(value.split(/\r?\n/).filter((line) => line.trim() !== ''))]
      } else if (op === 'join') return { ok: false, error: `${at}：join 只能接在 list 后面` }
      else if (op === 'count') { state = 'number'; value = value.length }
    } else if (state === 'list') {
      if (op === 'unique') value = [...new Set(value)]
      else if (op === 'join') { state = 'text'; value = value.join(arg === undefined || arg === '' ? '\n' : arg) }
      else if (op === 'count') { state = 'number'; value = value.length }
      else return { ok: false, error: `${at}：${op} 不能用在 list 上` }
    }
  }
  return { ok: true, value, type: state === 'number' ? 'number' : state === 'list' ? 'list' : 'text' }
}

/** 校验一个能力包；返回 { ok, errors, pack }（pack 是补过缺省值的规范化副本）。 */
export function validatePack(raw) {
  const errors = []
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, errors: ['包必须是对象'] }
  if (raw.schema !== PACK_SCHEMA) errors.push(`schema 必须是 ${PACK_SCHEMA}`)
  if (!isSafeId(raw.id)) errors.push('id 非法（小写字母开头、点分，如 whale.core）')
  if (typeof raw.name !== 'string' || !raw.name.trim()) errors.push('name 不能为空')
  if (raw.version !== undefined && (typeof raw.version !== 'string' || !raw.version.trim())) errors.push('version 给了就必须是非空字符串')
  if (raw.abilities === undefined) errors.push('abilities 不能为空')
  const abilities = Array.isArray(raw.abilities) ? raw.abilities : []
  if (Array.isArray(raw.abilities) && abilities.length === 0) errors.push('abilities 至少 1 条')
  if (abilities.length > MAX_ABILITIES) errors.push(`abilities 超过 ${MAX_ABILITIES} 条`)
  const seen = new Set()
  for (let i = 0; i < abilities.length; i++) {
    const a = abilities[i]
    const at = `abilities[${i}]`
    if (!a || typeof a !== 'object' || Array.isArray(a)) { errors.push(`${at} 必须是对象`); continue }
    if (!isSafeId(a.id)) errors.push(`${at}.id 非法`)
    else if (seen.has(a.id)) errors.push(`${at}.id 重复: ${a.id}`)
    else seen.add(a.id)
    if (typeof a.name !== 'string' || !a.name.trim()) errors.push(`${at}.name 不能为空`)
    if (a.defaultEnabled !== undefined && typeof a.defaultEnabled !== 'boolean') errors.push(`${at}.defaultEnabled 必须是布尔`)
    const kind = abilityKind(a)
    if (!kind) {
      // 混合定义也要报清楚，不能只说「缺执行定义」。
      const mixed = (Array.isArray(a.steps) && a.steps.length ? 1 : 0) + (typeof a.wasm === 'string' && a.wasm.trim() ? 1 : 0) + (a.kind === 'engine' && a.target ? 1 : 0)
      errors.push(mixed > 1 ? `${at} 执行定义只能有一种（steps / wasm / kind=engine）` : `${at} 缺少执行定义（steps / wasm / kind=engine+target）`)
      continue
    }
    if (kind === 'pipeline') for (const e of validateSteps(a.steps)) errors.push(`${at}.${e}`)
    if (kind === 'wasm' && (typeof a.wasm !== 'string' || !a.wasm.trim())) errors.push(`${at}.wasm 不能为空`)
    if (kind === 'engine' && (typeof a.target !== 'string' || !a.target.trim())) errors.push(`${at}.target 不能为空（engine 能力要指向引擎技能名）`)
  }
  if (raw.ui !== undefined && !Array.isArray(raw.ui)) errors.push('ui 必须是数组')
  if (!errors.length) {
    return {
      ok: true,
      pack: {
        ...raw,
        abilities: abilities.map((a) => ({ ...a, defaultEnabled: a.defaultEnabled !== false })),
      },
    }
  }
  return { ok: false, errors }
}

/** 包摘要（给 list/status 用，不暴露整包 JSON）。 */
export function packSummary(pack, entry = {}) {
  return {
    id: pack.id,
    name: pack.name,
    version: pack.version || '',
    provider: pack.provider || '',
    abilities: pack.abilities.length,
    installedAt: entry.installedAt || 0,
    source: entry.source || 'install',
    revision: entry.revision || 1,
  }
}

/** 鲸歌数据域：packs/ 与 registry.json 的读写；不改包就只碰这两个文件。 */
export class WhaleStore {
  constructor(dir = DEFAULT_DIR) {
    this.dir = resolve(dir)
    this.packsDir = join(this.dir, 'packs')
    this.registryPath = join(this.dir, 'registry.json')
  }

  ensure() {
    mkdirSync(this.packsDir, { recursive: true })
  }

  packPath(id) {
    if (!isSafeId(id)) return ''
    return join(this.packsDir, `${id}.json`)
  }

  installedIds() {
    try {
      return readdirSync(this.packsDir)
        .filter((f) => f.endsWith('.json') && isSafeId(f.slice(0, -5)))
        .map((f) => f.slice(0, -5))
        .sort()
    } catch { return [] }
  }

  readPack(id) {
    const p = this.packPath(id)
    if (!p || !existsSync(p)) return null
    try {
      const raw = JSON.parse(readFileSync(p, 'utf8'))
      return raw && raw.id === id ? raw : null
    } catch { return null }
  }

  writePack(pack) {
    if (!isSafeId(pack?.id)) throw new Error('包 id 非法')
    writeFileSync(this.packPath(pack.id), JSON.stringify(pack, null, 2))
  }

  registry() {
    try {
      const r = JSON.parse(readFileSync(this.registryPath, 'utf8'))
      if (r && typeof r === 'object' && r.packs && typeof r.packs === 'object') return r
    } catch { /* 首次运行或文件坏掉都当空 */ }
    return { version: 1, packs: {} }
  }

  saveRegistry(reg) {
    writeFileSync(this.registryPath, JSON.stringify(reg, null, 2))
  }

  /** 装包：先校验，再落盘；已装过的同 id 包算覆盖（revision 递增），启停覆盖保留。 */
  install(rawPack, { source = 'install' } = {}) {
    const checked = validatePack(rawPack)
    if (!checked.ok) return { ok: false, errors: checked.errors }
    const { pack } = checked
    const existed = Boolean(this.readPack(pack.id))
    this.writePack(pack)
    const reg = this.registry()
    const entry = reg.packs[pack.id] || {}
    reg.packs[pack.id] = {
      installedAt: entry.installedAt || Date.now(),
      source: existed ? entry.source || source : source,
      revision: (entry.revision || 0) + 1,
      ...(entry.enabled ? { enabled: entry.enabled } : {}),
    }
    this.saveRegistry(reg)
    return { ok: true, id: pack.id, replaced: existed, revision: reg.packs[pack.id].revision }
  }

  uninstall(id) {
    if (!isSafeId(id)) return { ok: false, error: '包 id 非法' }
    if (!this.readPack(id)) return { ok: false, error: `没有包 ${id}` }
    // 删除：直接 unlink；readdir 只认 .json，不存在也不会残留。
    try { unlinkSync(this.packPath(id)) } catch { /* 文件已经不在了，当成功 */ }
    const reg = this.registry()
    delete reg.packs[id]
    this.saveRegistry(reg)
    return { ok: true, id }
  }

  /** 启停：ability 为空 = 整包；不传能力名时覆盖该包全部能力。 */
  setEnabled(packId, abilityId, enabled) {
    const pack = this.readPack(packId)
    if (!pack) return { ok: false, error: `没有包 ${packId}` }
    if (abilityId && !pack.abilities.some((a) => a.id === abilityId)) return { ok: false, error: `包 ${packId} 里没有能力 ${abilityId}` }
    const reg = this.registry()
    const entry = reg.packs[packId] || (reg.packs[packId] = { installedAt: Date.now(), source: 'install', revision: 0 })
    const next = { ...(entry.enabled || {}) }
    if (abilityId) next[abilityId] = Boolean(enabled)
    else for (const a of pack.abilities) next[a.id] = Boolean(enabled)
    entry.enabled = next
    entry.revision = (entry.revision || 0) + 1
    reg.packs[packId] = entry
    this.saveRegistry(reg)
    return { ok: true, pack: packId, ...(abilityId ? { ability: abilityId } : { abilities: pack.abilities.length }), enabled: Boolean(enabled) }
  }

  /** 运行时是否启用：registry 覆盖优先，没有覆盖就看 defaultEnabled。 */
  enabledOf(pack, ability) {
    const v = this.registry().packs?.[pack.id]?.enabled?.[ability.id]
    return v === undefined ? ability.defaultEnabled !== false : v === true
  }

  list() {
    const reg = this.registry()
    return this.installedIds().map((id) => {
      const pack = this.readPack(id)
      if (!pack) return null
      return { pack, entry: reg.packs[id] || {}, rows: pack.abilities.map((a) => ({ ...a, enabled: this.enabledOf(pack, a) })) }
    }).filter(Boolean)
  }

  /** 首次启动装入内置包（只在缺的时候装；装不进去不炸插件）。 */
  ensureBuiltin(packs) {
    const seeded = []
    for (const pack of packs) {
      if (!pack || !pack.id) continue
      if (this.readPack(pack.id)) continue
      try {
        const r = this.install(pack, { source: 'builtin' })
        if (r.ok) seeded.push(pack.id)
      } catch { /* 单个内置包坏掉不影响其他包 */ }
    }
    return seeded
  }
}
