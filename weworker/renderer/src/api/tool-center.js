export async function requestToolCenter(command, signal) {
  const bridge = window.electronAPI?.toolCenter
  if (!bridge) throw new Error('当前环境不支持管理工具，请使用桌面客户端。')
  const reply = await bridge(command)
  signal.throwIfAborted()
  if (!reply?.ok) throw new Error(reply?.error || '请刷新工具目录并核实结果。')
  return reply.data
}
