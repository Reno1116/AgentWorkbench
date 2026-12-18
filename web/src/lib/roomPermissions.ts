import type { ApprovalTier, Member, Room } from '../types'

export type RoomMode = 'read_only' | ApprovalTier
export const roomModes = {
  read_only: { label: '只读模式', description: '可阅读项目、搜索代码和讨论方案，不能修改文件。' },
  auto: { label: '自动批准', description: '自动放行常规开发操作，需要确认时会询问。' },
  full: { label: '完整权限', description: '直接写入项目主目录，多人共享，无法从改动面板回退。Codex 和 Antigravity 关闭沙箱。发布仍需授权。' },
}

export function roomMode(room: Pick<Room, 'archived' | 'allowMemberWrite' | 'approvalTier'>): RoomMode {
  if (room.archived || !room.allowMemberWrite) return 'read_only'
  return room.approvalTier === 'full' ? 'full' : 'auto'
}

export function permissionPatch(mode: RoomMode) {
  return { allowMemberWrite: mode !== 'read_only', approvalTier: mode === 'read_only' ? 'auto' as const : mode }
}

export function memberPermission(room: Room, member: Member) {
  if (member.enabled === false) return '渠道已停用'
  if (member.gated) return '渠道已暂停'
  if (member.configState === 'unconfigured') return '需要配置'
  if (!member.available) return '当前不可用'
  if (roomMode(room) === 'read_only') return '房间只读'
  if (room.discussion && room.roster?.[member.id]?.tier === 1) return '讨论只读'
  if (!member.writeCapable) return member.writeTransport === 'none' ? '渠道不支持写入' : '未提供写入能力'
  if (member.degraded?.reason === 'no_tool_call_support') return '渠道不支持工具调用'
  if (member.degraded?.reason === 'handshake_failed') return '通道握手失败'
  return member.degraded ? '通道降级，工具受限' : '支持工作区写入'
}
