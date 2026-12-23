import { parseAllAdapters } from './adapter-parser.js'
import { getSiteEnabled } from './config.js'

/**
 * 当前启用的标准 Adapter 集合：默认启用，且未被站点设置显式关闭。
 * 与桌面 `contextual quick reply` 的准入集合同口径，渠道复用。
 */
export function getEnabledAdapterIdSet(): Set<string> {
  return new Set(
    [...parseAllAdapters()]
      .filter(([id, adapter]) => getSiteEnabled(id, adapter.defaultEnabled, adapter.managed?.enabled))
      .map(([id]) => id),
  )
}
