import { RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { getGalaxQuota } from '../../api'
import type { GalaxQuota } from '../../types'
import { Button } from '../ui/button'

const amount = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })
const yuan = (value: number | null) => value === null ? '不限' : '¥' + amount.format(value)

export function QuotaFooter() {
  const [quota, setQuota] = useState<GalaxQuota>()
  const [loading, setLoading] = useState(false)
  const pending = useRef<AbortController | null>(null)
  const load = useCallback(async (refresh = false) => {
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    setLoading(true)
    try {
      const result = await getGalaxQuota(refresh, controller.signal)
      if (!controller.signal.aborted) setQuota(result)
    } catch {
      if (!controller.signal.aborted) setQuota({ status: 'error', message: '额度不可用' })
    } finally {
      if (!controller.signal.aborted) {
        pending.current = null
        setLoading(false)
      }
    }
  }, [])
  useEffect(() => {
    void load()
    const refresh = () => { void load(true) }
    const timer = window.setInterval(() => { void load() }, 300_000)
    window.addEventListener('galax:quota-refresh', refresh)
    return () => {
      clearInterval(timer)
      window.removeEventListener('galax:quota-refresh', refresh)
      pending.current?.abort()
    }
  }, [load])

  const label = quota?.status === 'ready'
    ? `Galax 周 ${yuan(quota.week.remain)}/${yuan(quota.week.limit)} · 月 ${yuan(quota.month.remain)} · 并发 ${quota.concurrency.used}/${quota.concurrency.limit}`
    : quota?.status === 'unconfigured' ? 'Galax 未配置凭据' : quota ? '额度不可用' : '正在读取 Galax 额度'
  return <div className="flex shrink-0 items-center gap-1 border-t border-line pt-1 text-caption text-t2">
    <span role="status" className="min-w-0 flex-1 truncate tabular-nums" title={label}>{label}</span>
    <Button variant="ghost" size="icon" className="size-6 shrink-0" aria-label="刷新 Galax 额度"
      title="刷新 Galax 额度" disabled={loading} onClick={() => void load(true)}>
      <RefreshCw size={13} className={loading ? 'animate-spin' : undefined} />
    </Button>
  </div>
}
