import { Button } from '../ui/button'
import { Dialog, DialogBody, DialogFooter, DialogHeader } from '../ui/dialog'

export function UnsavedSettingsDialog({ pending, error, cancel, discard, save }: {
  pending: boolean; error?: string; cancel: () => void; discard: () => void; save: () => void
}) {
  return <Dialog label="保存设置修改？" size="sm" onDismiss={() => { if (!pending) cancel() }}>
    <DialogHeader>保存设置修改？</DialogHeader>
    <DialogBody className="grid gap-2">
      <p className="text-t2">有尚未保存的修改。放弃后将无法恢复。</p>
      {error && <p className="wb-caption text-danger" role="alert">{error}</p>}
    </DialogBody>
    <DialogFooter>
      <Button autoFocus disabled={pending} onClick={cancel}>继续编辑</Button>
      <Button variant="danger" disabled={pending} onClick={discard}>放弃修改</Button>
      <Button variant="primary" disabled={pending} onClick={save}>{pending ? '保存中…' : '保存并关闭'}</Button>
    </DialogFooter>
  </Dialog>
}
