import { useState } from 'react'
import { pickWorkspaceFolder } from '../../api'
import type { Room } from '../../types'
import { roomMode } from '../../lib/roomPermissions'
import { Button } from '../ui/button'
import { Dialog, DialogBody, DialogFooter, DialogHeader } from '../ui/dialog'

export function AuthorizedRootsDialog({ room, token, disabled, save, close }: {
  room: Room
  token: string
  disabled: boolean
  save: (paths: string[]) => Promise<void>
  close: () => void
}) {
  const [selected, setSelected] = useState('')
  const [picking, setPicking] = useState(false)
  const [error, setError] = useState('')
  const full = roomMode(room) === 'full'
  const roots = room.authorizedRoots ?? []
  const locked = disabled || picking
  async function choose() {
    setError('')
    setPicking(true)
    setSelected('')
    try {
      const result = await pickWorkspaceFolder(token)
      if (result.cancelled) return
      if (roots.includes(result.path)) return setError('此目录已授权')
      setSelected(result.path)
    } catch (e) {
      setError(e instanceof Error ? e.message : '目录选择失败')
    } finally { setPicking(false) }
  }
  async function apply(paths: string[]) {
    await save(paths)
    close()
  }
  return <Dialog label="管理已授权目录" onDismiss={() => { if (!picking) close() }}>
    <DialogHeader>管理已授权目录</DialogHeader>
    <DialogBody className="grid gap-3">
      <p className="wrap-anywhere">房间「{room.title}」 · {full ? '完整权限' : '仅完整权限时生效'}</p>
      <p className="text-warn">授权后，本房间成员可直接读写所选目录及其子目录。修改不计入工作树补丁，无法通过工作台回退。请只选择必要的目录。</p>
      {roots.length ? roots.map(path => <div key={path} className="flex items-center justify-between gap-2">
        <span className="min-w-0 wrap-anywhere">{path}</span>
        <Button size="sm" disabled={locked} onClick={() => void apply(roots.filter(root => root !== path))}>撤销授权</Button>
      </div>) : <p className="text-t2">尚未授权额外目录</p>}
      {selected && <p className="rounded-sm bg-sunken p-2 wrap-anywhere">待授权目录<br />{selected}</p>}
      {error && <p role="alert" className="text-danger">{error}</p>}
    </DialogBody>
    <DialogFooter>
      <Button disabled={picking} onClick={close}>关闭</Button>
      {full && <Button disabled={locked} onClick={() => void choose()}>{picking ? '选择中' : '选择目录'}</Button>}
      {full && selected && <Button variant="primary" disabled={locked || roots.includes(selected)}
        onClick={() => void apply([...roots, selected])}>确认授权读写</Button>}
    </DialogFooter>
  </Dialog>
}
