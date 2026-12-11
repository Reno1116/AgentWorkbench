import { X } from 'lucide-react'
import type { ReactNode } from 'react'
import { Button } from '../ui/button'
import { Drawer } from '../ui/drawer'
import { Segmented } from '../ui/segmented'

type Panel = 'members' | 'changes'
const tabs = [{ value: 'members', label: '成员/额度' }, { value: 'changes', label: '改动' }] as const

export function DrawerHost({ panel, onPanelChange, close, members, changes, file, pushed }: {
  panel: Panel | null; onPanelChange: (panel: Panel) => void; close: () => void
  members: ReactNode; changes: ReactNode; file?: ReactNode; pushed: boolean
}) {
  const open = panel !== null || Boolean(file)
  return <Drawer key={file ? 'file' : 'inspector'} id="workbench-inspector" aria-label={file ? '文件详情' : '成员、额度与改动'} open={open}
    className={pushed && open ? 'static col-start-3 row-start-1 min-h-0' : undefined}
    data-layout={pushed ? 'push' : 'overlay'} onDismiss={close}>
    {file ?? <>
    <div className="flex h-11 shrink-0 items-center justify-between border-b border-line px-3">
      <h2 className="wb-title-lg">{panel === 'changes' ? '待办与改动' : '成员与额度'}</h2>
      <Button variant="ghost" size="icon" data-drawer-focus aria-label="关闭右侧抽屉" onClick={close}><X size={15} strokeWidth={1.5} /></Button>
    </div>
    <div className="shrink-0 px-3 pt-3">
      <Segmented label="右侧面板" value={panel ?? 'members'} options={tabs} onChange={onPanelChange} />
    </div>
    {panel === 'members' && <div className="min-h-0 flex-1 overflow-auto overscroll-contain">{members}</div>}
    {panel === 'changes' && changes}
    </>}
  </Drawer>
}
