import type { QuotaAccount } from '../types'

type General = () => Promise<QuotaAccount>
type Reply = { error?: string; sample?: Record<string, unknown> }
const id = 'codex-gala'
const error = (message: string): QuotaAccount => ({ id, status: 'error', message })
const numeric = (v: unknown): v is string => typeof v === 'string' && /^\d{1,16}(?:\.\d{1,20})?$/.test(v)

function requestBars(): Promise<Reply | undefined> {
  const origin = location.origin
  const nonce = crypto.randomUUID()
  return new Promise(resolve => {
    let accepted = false
    const finish = (reply?: Reply) => {
      window.clearTimeout(timer)
      window.removeEventListener('message', receive)
      resolve(reply)
    }
    function receive(event: MessageEvent) {
      if (event.origin !== origin || event.source !== window || event.data?.id !== nonce) return
      if (!accepted && event.data.type === 'awb-quota-accepted') {
        accepted = true
        window.clearTimeout(timer)
        timer = window.setTimeout(() => finish({ error: 'timeout' }), 14000)
      }
      if (accepted && event.data.type === 'awb-quota-result') finish(event.data)
    }
    let timer = window.setTimeout(() => finish(), 600)
    window.addEventListener('message', receive)
    window.postMessage({ type: 'awb-quota-request', id: nonce }, origin)
  })
}

// A budget match is a consistency check, not proof of account identity.
export function verifyPortal(sample: Record<string, unknown>, account: QuotaAccount, now: number): QuotaAccount {
  const { remaining, limit, generalLimit, generalRemaining, updatedAt, resetsAt } = sample
  const budget = account.budgets?.[0]
  if (!numeric(remaining) || !numeric(limit) || Number(limit) <= 0 || Number(remaining) > Number(limit)
    || !numeric(generalLimit) || !numeric(generalRemaining)
    || typeof updatedAt !== 'string' || !(Math.abs(now - Date.parse(updatedAt)) < 60000)
    || (resetsAt != null && (typeof resetsAt !== 'string' || !(Date.parse(resetsAt) > now)))) {
    return error('门户额度格式异常或已过期')
  }
  if (account.status !== 'ready' || account.id !== 'claude-gala' || !numeric(budget?.remaining)
    || !numeric(budget?.limit) || Number(budget.limit) !== Number(generalLimit)
    || Math.abs(Number(budget.remaining) - Number(generalRemaining)) > 0.000001) {
    return error('通用额度未能与门户核对，请确认账号后重试')
  }
  return { id, status: 'ready', source: '公司门户', updatedAt, maxAgeSeconds: 600,
    budgets: [{ id: '0', label: '每周', remaining, limit, resetsAt: resetsAt ?? null }] }
}

let previous: QuotaAccount | undefined
let pending: Promise<QuotaAccount | undefined> | undefined
let lastAttempt = 0
let loginRequired = false

async function readPortal(getGeneral: General) {
  const reply = await requestBars()
  if (!reply) return undefined
  loginRequired = reply.error === 'login'
  if (!reply.sample) return error(reply.error === 'login' ? '请先登录公司门户，再手动刷新' : '公司门户未返回额度，请重试')
  return verifyPortal(reply.sample, await getGeneral(), Date.now())
}

export function queryExclusive(refresh = false, getGeneral?: General): Promise<QuotaAccount | undefined> {
  if (!getGeneral || typeof window === 'undefined' || !window.isSecureContext) return Promise.resolve(undefined)
  if (pending) return pending
  if (loginRequired && !refresh) return Promise.resolve(previous)
  const age = Date.now() - lastAttempt
  const reset = previous?.budgets?.[0]?.resetsAt
  if (previous && age >= 0 && age < (refresh ? 10000 : 300000) && !(reset && Date.parse(reset) <= Date.now())) {
    return Promise.resolve(previous)
  }
  lastAttempt = Date.now()
  previous = undefined
  pending = readPortal(getGeneral).then(value => {
    previous = value
    return value
  }).finally(() => { pending = undefined })
  return pending
}
