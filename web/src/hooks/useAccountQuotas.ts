import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { getAccountQuota, getGalaxQuota } from '../api'
import { accounts, expiresAt, galaxSample, type Account, type Sample } from '../lib/quota-display'
import { useQuotaPreferences } from '../lib/quota-preferences'

type Entry = { sample?: Sample; pending?: boolean }

export function useAccountQuotas(initial: Sample[]) {
  const { hidden } = useQuotaPreferences()
  const visible = useMemo(() => accounts.filter(a => !hidden.includes(a.id)), [hidden])
  const [entries, setEntries] = useState<Record<string, Entry>>(() =>
    Object.fromEntries(initial.map(sample => [sample.id, { sample }])))
  const active = useRef(new Map<string, AbortController>())
  const next = useRef(new Map<string, number>())
  const queued = useRef(false)
  const [clock, setClock] = useState(Date.now)

  const refresh = useCallback(async function load(account: Account, manual = true) {
    const { id, interval } = account
    if (active.current.has(id)) return
    const controller = new AbortController()
    active.current.set(id, controller)
    next.current.set(id, Date.now() + interval * 1000)
    setEntries(prev => ({ ...prev, [id]: { ...prev[id], pending: true } }))
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(35_000)])
      const sample = id === 'galax' ? galaxSample(await getGalaxQuota(manual, signal))
        : await getAccountQuota(id, manual, signal)
      if (!controller.signal.aborted) {
        setEntries(prev => ({ ...prev, [id]: { sample } }))
        const expiry = expiresAt(sample)
        if (expiry > Date.now()) next.current.set(id, Math.min(next.current.get(id)!, expiry))
      }
    } catch {
      if (!controller.signal.aborted) setEntries(prev => ({ ...prev, [id]: { sample: {
        ...prev[id]?.sample, id, status: 'error', message: '刷新失败，请稍后重试',
      } } }))
    } finally {
      if (active.current.get(id) === controller) {
        active.current.delete(id)
        if (id === 'galax' && queued.current) {
          queued.current = false
          void load(account)
        }
      }
    }
  }, [])

  useEffect(() => {
    const running = active.current
    return () => {
      running.forEach(controller => controller.abort())
      running.clear()
      next.current.clear()
    }
  }, [])

  useEffect(() => {
    for (const id of hidden) {
      active.current.get(id)?.abort()
      active.current.delete(id)
      next.current.delete(id)
    }
    const galax = visible.find(a => a.id === 'galax')
    if (!galax) queued.current = false
    function completed() {
      if (!galax) return
      if (active.current.has('galax')) queued.current = true
      else void refresh(galax)
    }
    window.addEventListener('galax:quota-refresh', completed)
    return () => window.removeEventListener('galax:quota-refresh', completed)
  }, [visible, hidden, refresh])

  // 请求中的旧记录也必须按实际截止时间置灰。
  useEffect(() => {
    let timer: number | undefined
    function check() {
      window.clearTimeout(timer)
      if (document.hidden) return
      const now = Date.now()
      let wake = Infinity
      for (const account of visible) {
        const { id } = account
        const sample = entries[id]?.sample ?? initial.find(a => a.id === id)
        if (sample?.status === 'ready') {
          const expiry = expiresAt(sample)
          if (expiry > now) wake = Math.min(wake, expiry)
          else if (expiry > clock) setClock(now)
        }
        if (active.current.has(id)) continue
        const due = next.current.get(id) ?? 0
        if (due <= now) void refresh(account, false)
        else wake = Math.min(wake, due)
      }
      if (Number.isFinite(wake)) timer = window.setTimeout(check, Math.max(1, wake - now))
    }
    check()
    document.addEventListener('visibilitychange', check)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', check)
    }
  }, [clock, entries, initial, visible, refresh])
  return { visible, entries, refresh, refreshAll: () => visible.forEach(account => void refresh(account)) }
}
