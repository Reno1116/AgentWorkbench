import { CircleAlert, FolderOpen, FolderPlus, MessageSquare, MessagesSquare } from 'lucide-react'
import { cn } from '@/lib/cn'
import { Button } from './button'

const states = {
  'no-workspace': { icon: FolderPlus, title: '暂无工作区', description: '选择本机文件夹创建工作区，再新建房间。' },
  'no-rooms': { icon: MessagesSquare, title: '暂无房间', description: '新建房间后，即可邀请成员协作。' },
  'no-room-selected': { icon: FolderOpen, title: '请选择房间', description: '从侧栏选择一个房间，继续协作。' },
  'no-messages': { icon: MessageSquare, title: '暂无消息', description: '发送第一条消息，或输入 @ 选择接收成员。' },
  error: { icon: CircleAlert, title: '加载失败', description: '请重试。' },
}

export function EmptyState({ variant, title, description, action, className }: {
  variant: keyof typeof states; title?: string; description?: string; action?: { label: string; onClick: () => void; disabled?: boolean }; className?: string
}) {
  const state = states[variant]
  return <section role={variant === 'error' ? 'alert' : undefined}
    className={cn('flex min-w-0 flex-col items-center justify-center gap-2 px-3 py-6 text-center wrap-anywhere', className)}>
    <state.icon size={48} strokeWidth={1.5} className="text-t3" aria-hidden="true" />
    <h2 className="wb-title-lg text-t1">{title ?? state.title}</h2>
    <p className="max-w-80 wb-body text-t2">{description ?? state.description}</p>
    {action && <Button variant="primary" size="lg" className="mt-1" disabled={action.disabled} onClick={action.onClick}>{action.label}</Button>}
  </section>
}
