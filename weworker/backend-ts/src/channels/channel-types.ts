export const CHANNEL_NAMES = { qq: 'QQ', feishu: '飞书', wecom: '企业微信', weixin: '微信' } as const
export type ChannelType = keyof typeof CHANNEL_NAMES
export const DEFAULT_CHANNEL_TYPES = Object.keys(CHANNEL_NAMES) as ChannelType[]
