import { useEffect, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from 'react'
import { TooltipProvider } from '../ui/tooltip'

const widthKey = 'wb.sidebar.width'
const defaultWidth = 240
const clampWidth = (width: number) => Math.min(460, Math.max(220, width))

function readWidth() {
  try {
    const stored = localStorage.getItem(widthKey)
    const width = Number(stored)
    return stored?.trim() && Number.isFinite(width) ? clampWidth(width) : defaultWidth
  } catch { return defaultWidth }
}

function saveWidth(width: number) {
  try { localStorage.setItem(widthKey, String(width)) } catch { /* Storage is optional. */ }
}

export function AppShell({ toolbar, sidebar, overlays, children, inspectorPushed }: {
  toolbar: ReactNode; sidebar: ReactNode; overlays: ReactNode; children: ReactNode; inspectorPushed: boolean
}) {
  const [sidebarWidth, setSidebarWidth] = useState(readWidth)
  const drag = useRef<{ id: number; x: number; startWidth: number; width: number; userSelect: string } | null>(null)
  const hasSidebar = Boolean(sidebar)

  useEffect(() => () => {
    if (!drag.current) return
    document.body.style.userSelect = drag.current.userSelect
    saveWidth(drag.current.width)
    drag.current = null
  }, [hasSidebar])

  function startResize(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || drag.current) return
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = {
      id: event.pointerId, x: event.clientX, startWidth: sidebarWidth,
      width: sidebarWidth, userSelect: document.body.style.userSelect,
    }
    document.body.style.userSelect = 'none'
  }

  function resize(event: PointerEvent<HTMLDivElement>) {
    const active = drag.current
    if (!active || active.id !== event.pointerId) return
    active.width = clampWidth(active.startWidth + event.clientX - active.x)
    setSidebarWidth(active.width)
  }

  function stopResize(event: PointerEvent<HTMLDivElement>) {
    const active = drag.current
    if (!active || active.id !== event.pointerId) return
    drag.current = null
    document.body.style.userSelect = active.userSelect
    saveWidth(active.width)
  }

  return <TooltipProvider delayDuration={400}>
    <div className="grid h-dvh min-w-0 grid-rows-[44px_minmax(0,1fr)] overflow-hidden bg-win text-t1">
      {toolbar}
      <div style={{ '--sidebar-w': `${sidebarWidth}px` } as CSSProperties}
        className={`relative grid min-h-0 min-w-0 overflow-hidden grid-cols-[minmax(0,1fr)] ${inspectorPushed
          ? 'min-[1100px]:grid-cols-[var(--sidebar-w,240px)_minmax(0,1fr)_320px]'
          : 'min-[1100px]:grid-cols-[var(--sidebar-w,240px)_minmax(0,1fr)]'}`}>
        <aside aria-label="会话列表" className="relative hidden min-h-0 min-w-0 border-r border-line bg-sidebar min-[1100px]:block">
          {sidebar}
          {hasSidebar && <div className="absolute inset-y-0 right-0 z-10 w-1.5 cursor-col-resize touch-none hover:bg-accent/40"
            title="拖动调整侧栏宽度，双击复位"
            onPointerDown={startResize} onPointerMove={resize} onPointerUp={stopResize}
            onPointerCancel={stopResize} onLostPointerCapture={stopResize}
            onDoubleClick={() => { setSidebarWidth(defaultWidth); saveWidth(defaultWidth) }} />}
        </aside>
        <main className="flex min-h-0 min-w-0 flex-col overflow-hidden bg-canvas">{children}</main>
        {overlays}
      </div>
    </div>
  </TooltipProvider>
}
