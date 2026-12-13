import { useCallback, useEffect, useRef, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { getAccountQuota } from '../../api'
import type { QuotaAccount } from '../../types'
import { AccountBadge } from '../Identity'
import { Badge } from '../ui/badge'
import { Button } from '../ui/button'
import { Progress } from '../ui/progress'

const rows = [
  ['claude-gala', 'Claude', '公司通用', 'company'],
  ['claude-me', 'Claude', '订阅', 'personal'],
  ['codex-gala', 'Codex', '公司专享', 'company'],
  ['codex', 'Codex', '订阅', 'personal'],
  ['deepseek', 'DeepSeek', '官方 API', 'personal'],
] as const

type Entry = { account?: QuotaAccount; pending: boolean }

function useAccountQuotas(initial: QuotaAccount[]) {
  const [entries, setEntries] = useState<Record<string, Entry>>(() =>
    Object.fromEntries(initial.map(account => [account.id, { account, pending: false }])))
  const pending = useRef(new Map<string, AbortController>())
  const refresh = useCallback(async (id: string, manual: boolean) => {
    if (pending.current.has(id)) return
    const controller = new AbortController()
    pending.current.set(id, controller)
    setEntries(prev => ({ ...prev, [id]: { ...prev[id], pending: true } }))
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(35_000)])
      const account = await getAccountQuota(id, manual, signal)
      // A successful response is authoritative, including an empty result after a config change.
      if (!controller.signal.aborted) setEntries(prev => ({ ...prev, [id]: { account, pending: false } }))
    } catch {
      if (!controller.signal.aborted) setEntries(prev => ({
        ...prev, [id]: { pending: false, account: {
          ...prev[id]?.account, id, status: 'error', message: '刷新失败，请稍后重试',
        } },
      }))
    } finally {
      if (pending.current.get(id) === controller) pending.current.delete(id)
    }
  }, [])
  const refreshAll = useCallback((manual: boolean) => {
    for (const [id] of rows) void refresh(id, manual)
  }, [refresh])
  useEffect(() => {
    const check = () => { if (!document.hidden) refreshAll(false) }
    check()
    const timer = window.setInterval(check, 60_000)
    document.addEventListener('visibilitychange', check)
    const active = pending.current
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', check)
      for (const controller of active.values()) controller.abort()
      active.clear()
    }
  }, [refreshAll])
  return { entries, refresh, refreshAll }
}

const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })
const format = (value: number) => value > 0 && value < .01 ? '<0.01' : number.format(value)
const numeric = (s: string | null) => s?.trim() && Number.isFinite(Number(s)) ? Number(s) : null
function time(value?: string | null, seconds = false) {
  if (!value || !Number.isFinite(Date.parse(value))) return ''
  return new Date(value).toLocaleString('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: seconds ? '2-digit' : undefined,
  })
}

type Meter = { label: string; value: string; fill?: number; reset?: string; exact?: string; low?: boolean }
function meters(account: QuotaAccount) {
  const values: Meter[] = []
  for (const item of account.windows ?? []) {
    const fill = item.remainingPercent
    const valid = typeof fill === 'number' && fill >= 0 && fill <= 100
    values.push({ label: item.label, value: valid ? format(fill) + '%' : '—', fill: valid ? fill : undefined, reset: time(item.resetsAt) })
  }
  for (const item of account.budgets ?? []) {
    const remaining = numeric(item.remaining), limit = numeric(item.limit)
    if (remaining === null || limit === null || limit <= 0) continue
    values.push({ label: item.label, value: format(remaining) + ' / ' + format(limit), exact: item.remaining + ' / ' + item.limit,
      fill: 100 * remaining / limit, reset: time(item.resetsAt),
      low: account.id === 'claude-gala' && remaining <= (account.reserveFloor ?? 50) })
  }
  for (const item of account.balances ?? []) {
    if (numeric(item.total) === null) continue
    values.push({ label: '余额', value: (item.currency === 'CNY' ? '¥' : item.currency + ' ') + item.total })
  }
  return values
}

function QuotaDetails({ account, title }: { account: QuotaAccount; title: string }) {
  const items = account.status === 'unconfigured' ? [] : meters(account)
  const reset = [...account.windows ?? [], ...account.budgets ?? []].some(item =>
    item.resetsAt && Date.parse(item.resetsAt) <= Date.now())
  const expired = account.status === 'stale' || reset || Boolean(account.updatedAt &&
    Date.now() - Date.parse(account.updatedAt) > (account.maxAgeSeconds ?? 600) * 1000)
  const current = !expired && account.status === 'ready'
  const stamp = time(account.updatedAt, true)
  const reason = account.status === 'error' ? account.message || '查询失败'
    : expired ? '数据已过期' : account.message || account.missing?.[0] || '暂无额度数据'
  return <>
    {(!current || !items.length) && <p className="wb-caption text-t2 wrap-anywhere" role="status">
      {items.length > 0 && <Badge variant="warn">上次记录，非当前值</Badge>} {reason}
    </p>}
    {items.map(({ label, value, fill, reset, exact, low }, index) =>
      <div key={index} className={current ? 'grid gap-1' : 'grid gap-1 text-t2'}>
        <div className="flex flex-wrap items-baseline gap-x-2">
          <span className="wb-caption text-t2">{label}{fill !== undefined && '剩余'}</span>
          {reset && <span className="wb-caption text-t2">{reset} 重置</span>}
          <b className="ml-auto wrap-anywhere font-mono tabular-nums" title={exact}>{value}</b>
        </div>
        {current && fill !== undefined && <Progress value={Math.max(0, Math.min(100, fill))} aria-label={title + label + '剩余'} />}
        {current && low && <div><Badge variant="warn">已到保留线（≤ {account.reserveFloor ?? 50}）</Badge></div>}
      </div>)}
    {current && account.available === false && <div><Badge variant="warn">账号当前不可用</Badge></div>}
    {stamp && <p className="wb-caption text-t2 tabular-nums">更新于 {stamp}</p>}
  </>
}

export function QuotaPanel({ initial }: { initial: QuotaAccount[] }) {
  const { entries, refresh, refreshAll } = useAccountQuotas(initial)
  return <section className="border-t border-line pt-2" aria-labelledby="panel-quota">
    <div className="flex items-center justify-between gap-2">
      <h3 id="panel-quota" className="wb-title-md">账号额度</h3>
      <Button variant="ghost" size="sm" disabled={rows.every(([id]) => entries[id]?.pending)}
        onClick={() => refreshAll(true)}>全部刷新</Button>
    </div>
    <ul className="divide-y divide-line">
      {rows.map(([id, label, description, kind]) => {
        const { account, pending } = entries[id] ?? {}
        const title = label + (kind === 'company' ? '公司号' : '个人号')
        const source = account?.mode ? { remote: '远程', local: '本机', snapshot: '快照' }[account.mode] : description
        return <li className="grid gap-1 py-2" key={id} aria-busy={pending}>
          <div className="flex flex-wrap items-center gap-1">
            <strong className="wb-title-md">{label}</strong><AccountBadge kind={kind} />
            <span className="wb-caption text-t2">{source}</span>
            <Button variant="ghost" size="icon" className="ml-auto" disabled={pending} aria-label={'刷新' + title + '额度'}
              onClick={() => void refresh(id, true)} title={pending ? '刷新中' : '刷新' + title + '额度'}>
              <RefreshCw size={14} aria-hidden className={pending ? 'motion-safe:animate-spin' : ''} />
            </Button>
          </div>
          {!account || account.status === 'loading' ? <p className="wb-caption text-t2">查询中…</p>
            : <QuotaDetails account={account} title={title} />}
        </li>
      })}
    </ul>
  </section>
}
