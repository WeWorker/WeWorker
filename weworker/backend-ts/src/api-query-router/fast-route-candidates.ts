/**
 * 候选路由的审批入口：把一条待审核候选变成可派发的输入 + 审批绑定。
 *
 * 边界是**工作区**，不是对话：列表接口本来就把整个工作区的候选都返回了，如果测试/启用
 * 再按「创建它的那个 workId」校验一次，同一工作区里切换对话后，列表里点得到的候选必然
 * 报 404。会话不是安全边界——固定的服务端参数也不会因为放宽这一点而出圈（预览、字段发现
 * 和落盘仍然只在服务端发生）。
 */
import type { DesktopRouteCandidateStore } from '../desktop-route-candidates.js'
import type { LocalRouteBase, LocalRouteBinding } from './local-approved-routes.js'

export function approvalBase(
  store: DesktopRouteCandidateStore,
  workspaceId: string,
  candidateId: string,
): LocalRouteBase | null {
  const verified = store.getRunnable(workspaceId, candidateId)
  if (!verified) return null
  return {
    workspaceId,
    scope: 'machine',
    question: verified.candidate.question,
    tool: `${verified.candidate.tool.adapterId}.${verified.candidate.tool.toolId}`,
    args: { ...verified.args },
  }
}

/** 审批绑定：候选 ID + 工作区 + 预览时的问法与固定参数，一致才允许保存和移除。 */
export function approvalBinding(base: LocalRouteBase, candidateId: string): LocalRouteBinding {
  return {
    candidateId,
    workspaceId: base.workspaceId,
    question: base.question,
    tool: base.tool,
    args: base.args,
  }
}
