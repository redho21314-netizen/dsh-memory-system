// 记忆系统（Memory System）插件入口。
// 三块平行：忆潮（memory.js，记忆卡/注入/召回/因果链）、
// 沉沙（compress.js，上下文压缩/折叠/冷库）、鲸歌（whale.js，思考引擎：梦游归纳/跨主题联想/自学习）。
// 本入口只做组装：config.memory 启动忆潮块，config.compress 启动沉沙块，config.whale 启动鲸歌块。
// 忆潮卡库由这里建一份共享实例传给鲸歌（鲸歌只读它，写卡走忆潮自己的确认流程）。
import { HippocampusStore, DEFAULT_DATA_DIR } from './lib/store.js'
import { apply as applyMemory } from './memory.js'
import { apply as applyCompress } from './compress.js'
import { apply as applyWhale } from './whale.js'

export const name = 'memory-system'
export const inject = ['tools']

export async function apply(ctx, config = {}) {
  const memCfg = config.memory || {}
  const dataDir = typeof memCfg.dataDir === 'string' && memCfg.dataDir.trim() ? memCfg.dataDir.trim() : DEFAULT_DATA_DIR
  const memoryStore = new HippocampusStore(dataDir)
  memoryStore.ensure()

  await applyMemory(ctx, memCfg)
  applyCompress(ctx, config.compress || {})
  applyWhale(ctx, config.whale || {}, { memoryStore })
}
