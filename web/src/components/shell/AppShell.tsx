import type { ReactNode } from 'react'
import { TooltipProvider } from '../ui/tooltip'

export function AppShell({ toolbar, sidebar, overlays, children, inspectorPushed }: {
  toolbar: ReactNode; sidebar: ReactNode; overlays: ReactNode; children: ReactNode; inspectorPushed: boolean
}) {
  return <TooltipProvider delayDuration={400}>
    <div className="grid h-dvh min-w-0 grid-rows-[44px_minmax(0,1fr)] overflow-hidden bg-win text-t1">
      {toolbar}
      <div className={`relative grid min-h-0 min-w-0 overflow-hidden ${inspectorPushed
        ? 'grid-cols-[240px_minmax(0,1fr)_320px]' : 'grid-cols-[minmax(0,1fr)] min-[1100px]:grid-cols-[240px_minmax(0,1fr)]'}`}>
        <aside aria-label="会话列表" className="hidden min-h-0 min-w-0 border-r border-line bg-sidebar min-[1100px]:block">{sidebar}</aside>
        <main className="flex min-h-0 min-w-0 flex-col overflow-hidden bg-canvas">{children}</main>
        {overlays}
      </div>
    </div>
  </TooltipProvider>
}
