import type { QuotaAccount } from '../types'

type Request = <T>(url: string, init?: RequestInit) => Promise<T>
type Exclusive = (refresh: boolean, getGeneral: () => Promise<QuotaAccount>) => Promise<QuotaAccount | undefined>

export function createQuotaQuery(request: Request, exclusive: Exclusive) {
  return async function query(id: string, refresh: boolean, signal: AbortSignal): Promise<QuotaAccount> {
    if (id === 'codex-gala') {
      // Portal reads can be shared by a newly mounted panel after the first one closes.
      const portal = await exclusive(refresh, () => query('claude-gala', true, AbortSignal.timeout(10_000)))
      signal.throwIfAborted()
      if (portal?.id === id) return portal
    }
    const params = new URLSearchParams({ id })
    if (refresh) params.set('refresh', '1')
    const { accounts } = await request<{ accounts: QuotaAccount[] }>('/api/quotas?' + params, { signal, cache: 'no-store' })
    const account = accounts.find(item => item.id === id)
    if (!account) throw new Error('缺少该账号的额度')
    return account
  }
}
