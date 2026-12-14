import type { ChannelsConfig } from '../config.js'
import { DEFAULT_CHANNEL_TYPES, type ChannelType } from './channel-types.js'
import type { ChannelManager } from './channel-manager.js'

export function hasDefaultChannelCredentials(channels: ChannelsConfig, type: ChannelType): boolean {
  const fields = type === 'weixin' ? [channels.weixin.token]
    : type === 'wecom' ? [channels.wecom.bot_id, channels.wecom.secret]
      : [channels[type].app_id, channels[type].app_secret]
  return fields.every(value => typeof value === 'string' && value.trim().length > 0)
}

export async function syncDefaultChannels(
  channels: ChannelsConfig,
  manager: Pick<ChannelManager, 'unregister'>,
  sync: Record<ChannelType, () => Promise<void>>,
): Promise<void> {
  const enabled = DEFAULT_CHANNEL_TYPES.filter(type => channels[type].enabled)
  if (enabled.length > 1) throw new Error('Only one default channel may be enabled')
  // The dedicated bots use separate manager keys. Stop only disabled default
  // connections, and wait for their teardown before starting the winner.
  for (const type of DEFAULT_CHANNEL_TYPES) {
    if (!channels[type].enabled) await manager.unregister(type)
  }
  if (enabled[0]) await sync[enabled[0]]()
}
