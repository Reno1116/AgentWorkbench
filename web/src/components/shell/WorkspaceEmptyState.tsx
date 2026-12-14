import { useLayoutEffect, useRef, useState } from 'react'
import { pickWorkspaceFolder, type FolderSelection } from '../../api'
import { EmptyState } from '../ui/empty-state'

export function WorkspaceEmptyState({ picking, chooseFolder }: {
  picking: boolean; chooseFolder: () => Promise<void>
}) {
  return <EmptyState variant="no-rooms" className="flex-1" title="暂无工作区"
    description="选择本机文件夹创建工作区，再新建房间。"
    action={{ label: picking ? '等待系统窗口…' : '新建工作区', onClick: () => void chooseFolder(), disabled: picking }} />
}

type FocusReturn = { trigger: HTMLElement; moved: boolean }

function watchFocus(trigger: HTMLElement) {
  const target: FocusReturn = { trigger, moved: false }
  const moved = (event: Event) => {
    if (event.target !== document.body && event.target !== trigger) target.moved = true
  }
  const pointer = (event: Event) => { if (!trigger.contains(event.target as Node)) target.moved = true }
  const keyboard = (event: KeyboardEvent) => { if (event.key === 'Tab') target.moved = true }
  document.addEventListener('focusin', moved)
  document.addEventListener('pointerdown', pointer)
  document.addEventListener('keydown', keyboard)
  return { target, stop: () => {
    document.removeEventListener('focusin', moved)
    document.removeEventListener('pointerdown', pointer)
    document.removeEventListener('keydown', keyboard)
  } }
}

// 所有入口共用同一把同步锁，覆盖 React 尚未提交禁用状态的连续点击。
export function useWorkspacePicker(token: string | undefined, onSelected: () => void) {
  const [folder, setFolder] = useState<FolderSelection>()
  const [picking, setPicking] = useState(false)
  const [pickerError, setPickerError] = useState('')
  const [workspaceNotice, setWorkspaceNotice] = useState('')
  const pending = useRef(false)
  const opener = useRef<FocusReturn | null>(null)
  const restore = useRef<FocusReturn | null>(null)
  useLayoutEffect(() => {
    if (picking || !restore.current) return
    const { trigger, moved } = restore.current
    restore.current = null
    // DOM 提交后按钮已重新启用，弹窗卸载也已完成；不覆盖用户主动选择的新焦点。
    if (!moved && trigger.isConnected && trigger.getClientRects().length && !trigger.matches(':disabled')
      && (document.activeElement === document.body || document.activeElement === trigger)) trigger.focus({ preventScroll: true })
  }, [picking, folder])

  function closeWorkspace() {
    restore.current = opener.current
    setFolder(undefined)
    setPickerError('')
  }

  async function chooseFolder() {
    if (!token || pending.current) return
    pending.current = true
    const active = document.activeElement
    const focus = active instanceof HTMLElement && active !== document.body ? watchFocus(active) : null
    if (!folder) opener.current = focus?.target ?? null
    setPicking(true)
    setPickerError('')
    setWorkspaceNotice('')
    try {
      const next = await pickWorkspaceFolder(token)
      if (!next.cancelled) {
        onSelected()
        setFolder(next)
      } else restore.current = focus?.target ?? null
    } catch (error) {
      restore.current = focus?.target ?? null
      setPickerError(error instanceof Error ? error.message : '无法选择文件夹')
    } finally {
      focus?.stop()
      pending.current = false
      setPicking(false)
    }
  }

  return { folder, setFolder, picking, pickerError, setPickerError, workspaceNotice, setWorkspaceNotice, chooseFolder, closeWorkspace }
}
