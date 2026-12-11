import { useState, type FormEvent } from 'react'
import type { Room } from '../../types'
import { Button } from '../ui/button'
import { Dialog } from '../ui/dialog'

export function DeleteRoomDialog({ room, trigger, remove, close }: {
  room: Room; trigger: HTMLElement | null; remove: () => Promise<void>; close: () => void
}) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')

  async function confirm(event: FormEvent) {
    event.preventDefault()
    if (pending) return
    setPending(true)
    setError('')
    try { await remove() }
    catch (failure) { setError(failure instanceof Error ? failure.message : '删除失败') }
    finally { setPending(false) }
  }

  return <Dialog label="确认删除房间" returnFocus={trigger} className="w-[400px]" onDismiss={() => { if (!pending) close() }}>
    <form className="grid gap-3 p-4 wrap-anywhere" onSubmit={confirm}>
      <h2 className="wb-title-lg">删除房间</h2>
      <p>「<strong>{room.title}</strong>」的聊天记录和会话数据将永久删除，无法恢复。</p>
      {error && <p role="alert" className="text-danger">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button autoFocus disabled={pending} onClick={close}>取消</Button>
        <Button type="submit" variant="danger" disabled={pending}>{pending ? '删除中' : '确认删除'}</Button>
      </div>
    </form>
  </Dialog>
}

