import { Check, Shield, ShieldAlert } from 'lucide-react'
import type { ApprovalTier, Room } from '../../types'
import { Button } from '../ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../ui/dropdown-menu'

const APPROVAL_OPTIONS: { value: ApprovalTier; label: string; description: string; icon: typeof Shield }[] = [
  { value: 'auto', label: '自动批准', description: '安全操作自动放行，高风险写入或命令弹窗确认。', icon: Shield },
  { value: 'full', label: '完整权限', description: '自动批准所有工作区操作，仅保留硬安全红线。', icon: ShieldAlert },
]

export function ApprovalMenu({ approvalTier, room, permissionsDisabled, changePermissions }: {
  approvalTier: ApprovalTier
  room: Room
  permissionsDisabled: boolean
  changePermissions: (patch: Pick<Room, 'allowMemberWrite' | 'approvalTier'>) => Promise<void>
}) {
  const currentApproval = APPROVAL_OPTIONS.find(option => option.value === approvalTier) ?? APPROVAL_OPTIONS[0]
  const ApprovalIcon = currentApproval.icon
  const label = `审批权限：${currentApproval.label}，点击切换`
  return <DropdownMenu modal={false}>
    <DropdownMenuTrigger asChild>
      <Button variant="ghost" size="icon" disabled={permissionsDisabled} aria-label={label} title={label}>
        <ApprovalIcon aria-hidden="true" size={16} strokeWidth={1.6} className={approvalTier === 'full' ? 'text-warn' : 'text-t2'} />
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent side="top" align="end" sideOffset={8} className="w-72 p-1.5">
      <div className="px-2 py-1 wb-caption font-medium text-t2">审批权限</div>
      {APPROVAL_OPTIONS.map(option => {
        const OptionIcon = option.icon
        const selected = option.value === approvalTier
        return <DropdownMenuItem key={option.value} role="menuitemradio" aria-checked={selected}
          className="items-start gap-2.5 rounded-sm px-2 py-2"
          onSelect={() => {
            if (option.value !== approvalTier || room.allowMemberWrite !== true) {
              void changePermissions({ allowMemberWrite: true, approvalTier: option.value })
            }
          }}>
          <OptionIcon size={16} strokeWidth={1.6} className={`mt-0.5 shrink-0 ${option.value === 'full' ? 'text-warn' : 'text-t2'}`} />
          <div className="min-w-0 flex-1">
            <div className="wb-body font-medium text-t1">{option.label}</div>
            <div className="wb-caption text-t2">{option.description}</div>
          </div>
          <Check size={15} strokeWidth={1.75} className={`mt-0.5 shrink-0 text-accent ${selected ? 'opacity-100' : 'opacity-0'}`} />
        </DropdownMenuItem>
      })}
    </DropdownMenuContent>
  </DropdownMenu>
}
