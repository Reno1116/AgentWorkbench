import { useSyncExternalStore } from 'react'

const key = 'wb.quota.hiddenAccounts'
export function parseHidden(raw: string | null) {
  try {
    const value = JSON.parse(raw ?? '[]')
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []
  } catch { return [] }
}

function read() {
  try { return parseHidden(localStorage.getItem(key)) } catch { return [] }
}

let state = { hidden: read(), failed: false }
const listeners = new Set<() => void>()
function publish(hidden: string[], failed: boolean) {
  state = { hidden, failed }
  listeners.forEach(listener => listener())
}

export function saveHidden(hidden: string[]) {
  try { localStorage.setItem(key, JSON.stringify(hidden)) }
  catch { return publish(hidden, true) }
  publish(hidden, false)
}

function changed(event: StorageEvent) {
  if (event.key === key || event.key === null) publish(read(), false)
}

function subscribe(listener: () => void) {
  if (!listeners.size) window.addEventListener('storage', changed)
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (!listeners.size) window.removeEventListener('storage', changed)
  }
}

const snapshot = () => state
export const useQuotaPreferences = () => useSyncExternalStore(subscribe, snapshot, snapshot)
