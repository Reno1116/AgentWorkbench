import { useAccountQuotas } from '../../hooks/useAccountQuotas'
import { displayQuota, type Sample } from '../../lib/quota-display'
import { QuotaDetails } from './QuotaDetails'

export function QuotaFooter({ initial }: { initial: Sample[] }) {
  const { visible, entries, refresh, refreshAll } = useAccountQuotas(initial)
  if (!visible.length) return null
  return <section aria-label="账号额度"
    className="-mx-2 grid shrink-0 grid-cols-[repeat(auto-fit,minmax(clamp(26%,103px,100%),1fr))] gap-y-1 border-t border-line pt-1">
    {visible.map(account => {
      const entry = entries[account.id]
      const sample = entry?.sample ?? initial.find(a => a.id === account.id)
      return <QuotaDetails key={account.id} account={account} view={displayQuota(account.id, sample)}
        pending={!!entry?.pending} refresh={() => void refresh(account)} refreshAll={refreshAll} />
    })}
  </section>
}
