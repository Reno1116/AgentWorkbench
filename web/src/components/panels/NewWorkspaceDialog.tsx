import { useState, type FormEvent } from 'react'
import type { FolderSelection } from '../../api'
import { Button } from '../ui/button'
import { Dialog } from '../ui/dialog'
import { Input } from '../ui/input'

export function NewWorkspaceDialog({ selection, picking, pickerError, repick, save, close }: {
  selection: FolderSelection; picking: boolean; pickerError: string; repick: () => Promise<void>
  save: (label: string) => Promise<void>; close: () => void
}) {
  const [label, setLabel] = useState(() => selection.path.split(/[\\/]/).filter(Boolean).at(-1) ?? '')
  const [saving, setSaving] = useState(false)
  const [used, setUsed] = useState(false)
  const [error, setError] = useState('')
  // 焦点由工作区流程按取消/成功和用户移焦情况恢复；阻止 Dialog 卸载时无条件还焦点。
  const [focusFallback] = useState(() => typeof document === 'undefined' ? undefined : document.createElement('span'))
  const pending = saving || picking
  const valid = Boolean(label.trim()) && label.trim().length <= 120

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (pending || used || !valid) return
    setSaving(true)
    setUsed(true)
    setError('')
    try { await save(label.trim()) }
    catch (failure) { setError(failure instanceof Error ? failure.message : '工作区创建失败') }
    finally { setSaving(false) }
  }

  return <Dialog label="新建工作区" size="md" returnFocus={focusFallback} onDismiss={() => { if (!pending) close() }}>
    <form className="grid gap-3 p-4" onSubmit={submit}>
      <h2 className="wb-title-lg">新建工作区</h2>
      <div className="grid gap-1">
        <label htmlFor="workspace-path" className="wb-caption text-t2">文件夹</label>
        <div className="flex items-center gap-2">
          <Input id="workspace-path" className="min-w-0 flex-1" value={selection.path} title={selection.path} readOnly />
          <Button variant="outline" disabled={pending} onClick={() => void repick()}>{picking ? '等待系统窗口…' : '重新选择'}</Button>
        </div>
      </div>
      <label className="grid gap-1 wb-caption text-t2">工作区名称
        <Input autoFocus value={label} disabled={saving} onChange={event => setLabel(event.target.value)} />
      </label>
      {!valid && <p className="wb-caption text-t2">请输入 1 至 120 个字符</p>}
      {pickerError && <p role="alert" className="text-danger wrap-anywhere">{pickerError}</p>}
      {error && <p role="alert" className="text-danger wrap-anywhere">{error}。请重新选择文件夹后提交。</p>}
      <div className="flex justify-end gap-2">
        <Button disabled={pending} onClick={close}>取消</Button>
        <Button variant="primary" type="submit" disabled={pending || used || !valid}>{saving ? '创建中…' : '创建工作区'}</Button>
      </div>
    </form>
  </Dialog>
}
