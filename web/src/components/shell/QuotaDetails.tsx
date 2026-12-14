import { useState } from 'react'
import type { Account, displayQuota } from '../../lib/quota-display'
import { Button } from '../ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../ui/dropdown-menu'
import { RingProgress } from '../ui/ring-progress'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'

export function QuotaDetails({ account, view, pending, refresh, refreshAll }: {
  account: Account; view: ReturnType<typeof displayQuota>; pending: boolean
  refresh: () => void; refreshAll: () => void
}) {
  const [open, setOpen] = useState(false)
  const [hover, setHover] = useState(false)
  const details = <div className="grid gap-1 p-1 wb-caption">
    <strong className="wb-title-sm">{account.name}</strong>
    <div className="whitespace-pre-line tabular-nums wrap-anywhere">{view.details}</div>
    {pending && <span role="status" className="text-t2">正在刷新…</span>}
  </div>
  return <DropdownMenu open={open} onOpenChange={value => { setOpen(value); setHover(false) }}>
    <Tooltip delayDuration={300} open={!open && hover} onOpenChange={setHover}>
      <TooltipTrigger asChild>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" aria-label={account.name + '额度，' + view.details} aria-busy={pending}
            className="h-auto min-w-0 justify-start gap-1 border-0 px-0 text-t1">
            <RingProgress outer={view.outer} inner={view.inner} label={view.details} />
            <span className="grid text-left wb-caption">
              <span>{account.short}</span>
              {view.reset && <span className="tabular-nums text-t2">{view.reset}</span>}
            </span>
          </Button>
        </DropdownMenuTrigger>
      </TooltipTrigger>
      <TooltipContent side="right" collisionPadding={8} className="max-h-[90dvh] max-w-[min(16rem,90vw)] overflow-auto">
        {details}
      </TooltipContent>
    </Tooltip>
    <DropdownMenuContent side="right" collisionPadding={8} className="w-56">
      {details}
      <DropdownMenuItem disabled={pending} onSelect={event => { event.preventDefault(); refresh() }}>
        刷新当前账号
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={event => { event.preventDefault(); refreshAll() }}>刷新全部已展示账号</DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
}
