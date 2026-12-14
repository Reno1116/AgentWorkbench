import type { GalaxQuota, QuotaAccount } from '../types'

export const accounts = [
  { id: 'claude-gala', name: 'Claude 公司通用', short: 'Claude 公', interval: 60 },
  { id: 'claude-me', name: 'Claude 个人订阅', short: 'Claude 私', interval: 300 },
  { id: 'codex-gala', name: 'Codex 公司专享', short: 'Codex 公', interval: 60 },
  { id: 'codex', name: 'Codex 个人订阅', short: 'Codex 私', interval: 60 },
  { id: 'deepseek', name: 'DeepSeek 官方 API', short: 'DeepSeek', interval: 300 },
  { id: 'galax', name: 'Galax 创作额度', short: 'Galax', interval: 300 },
] as const

export type Account = typeof accounts[number]
export type Sample = QuotaAccount & { extra?: string[] }

export function galaxSample(data: GalaxQuota): Sample {
  const base = { id: 'galax', status: data.status, source: 'Galax CLI' }
  if (data.status !== 'ready') return { ...base, message: data.status === 'error' ? data.message : undefined }
  const { concurrency, rateLimit } = data
  return { ...base, updatedAt: data.fetchedAt,
    budgets: (['month', 'week'] as const).map(period => ({
      id: period, period, label: period === 'month' ? '每月' : '每周',
      limit: data[period].limit?.toString() ?? null, remaining: data[period].remain?.toString() ?? null,
    })),
    extra: [`并发使用 ${concurrency.used} / ${concurrency.limit}`,
      `请求频率 ${rateLimit.used} / ${rateLimit.limit}（${rateLimit.windowSeconds} 秒）`],
  }
}

function time(raw?: string | null) {
  const date = new Date(raw ?? '')
  if (!Number.isFinite(+date)) return ''
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

const numeric = (s?: string | null) => s?.trim() && Number.isFinite(Number(s)) ? Number(s) : null
const clamp = (n: number) => Math.min(1, Math.max(0, n))
const hours: Record<string, number> = { hour: 1, day: 24, week: 168, month: 730, year: 8766 }
type Meter = { ratio: number | null; reset?: string; text: string }

function scales(id: string, sample: Sample): Meter[] {
  if (id === 'deepseek') {
    const balances = sample.balances ?? []
    const total = numeric(balances.find(item => item.currency === 'CNY')?.total)
    const lines = balances.flatMap(item => {
      const prefix = item.currency === 'CNY' ? '¥' : item.currency + ' '
      return [['当前余额', item.total], ['充值余额', item.toppedUp], ['赠送余额', item.granted]]
        .flatMap(([key, value]) => numeric(value) === null ? [] : [key + ' ' + prefix + value])
    })
    lines.push(total === null ? '缺少人民币余额' : '圆环参考上限 ¥100')
    return [{ ratio: total === null ? null : clamp(total / 100), text: lines.join('\n') }]
  }
  if (id === 'codex' || id === 'claude-me') {
    const windows = sample.windows ?? []
    const find = (minutes: number, label: string) => windows.find(w => w.minutes === minutes || (!w.minutes && w.label === label))
    const week = find(10080, '每周'), short = find(300, '5 小时')
    const meter = (label: string, w?: typeof week): Meter => {
      const n = w?.remainingPercent
      const valid = typeof n === 'number' && n >= 0 && n <= 100
      return { ratio: valid ? n / 100 : null, reset: time(w?.resetsAt),
        text: label + '剩余 ' + (valid ? n + '%' : '未知') }
    }
    return [meter('每周', week), meter('5 小时', short),
      ...windows.filter(w => w !== week && w !== short).map(w => meter(w.label, w))]
  }
  const budgets = sample.budgets ?? []
  if (!budgets.length && id === 'galax') return [{ ratio: null, text: '每月未知' }, { ratio: null, text: '每周未知' }]
  const duration = (item: typeof budgets[number]) => (hours[item.period ?? ''] ?? 0) * (item.interval || 1)
  const sorted = [...budgets].sort((a, b) => duration(b) - duration(a))
  if (sorted.length > 2) sorted.splice(1, 0, sorted.pop()!)
  return sorted.map(item => {
    const left = numeric(item.remaining), limit = numeric(item.limit)
    const ratio = left === null || limit === null || limit <= 0 ? null : clamp(left / limit)
    const unit = id === 'galax' ? '¥' : ''
    const value = left === null ? '未知' : unit + item.remaining
    const max = limit === null ? '无上限数据' : unit + item.limit
    return { ratio, reset: time(item.resetsAt),
      text: `${item.label || '预算'}剩余 ${value} / ${max}${ratio === null ? '（无法计算比例）' : ''}` }
  })
}

export function expiresAt(sample: Sample) {
  const ageLimit = Date.parse(sample.updatedAt ?? '') + (sample.maxAgeSeconds ?? 600) * 1000
  const resets = [...sample.windows ?? [], ...sample.budgets ?? []].map(w => Date.parse(w.resetsAt ?? ''))
  return Math.min(ageLimit, ...resets.filter(Number.isFinite))
}

export function displayQuota(id: string, sample?: Sample, now = Date.now()) {
  const status = sample?.status ?? 'loading'
  const data = status === 'unconfigured' || status === 'loading' ? undefined : sample
  const validTime = data && expiresAt(data) > now && Date.parse(data.updatedAt ?? '') <= now + 60000
  const reason = status === 'unconfigured' ? sample?.missing?.[0] || sample?.message || '未配置'
    : status === 'loading' ? '正在读取额度'
    : status === 'error' ? sample?.message || '查询失败'
    : status === 'stale' || !validTime ? '数据已过期'
    : status !== 'ready' || data.available === false ? '账号当前不可用' : ''
  const items = scales(id, data ?? { id })
  const hasRecord = data?.windows?.length || data?.budgets?.length || data?.balances?.length
  const mode = data?.mode && { remote: '远程', local: '本机', snapshot: '快照' }[data.mode]
  const details = [
    reason, reason && hasRecord && (status !== 'ready' || !validTime) ? '上次记录，非当前值' : '',
    ...(hasRecord ? items.map(m => m.text + (m.reset ? '\n重置时间 ' + m.reset : '')) : reason ? [] : ['暂无额度数据']),
    ...(data?.extra ?? []), mode || data?.source, time(data?.updatedAt) && '更新于 ' + time(data?.updatedAt),
  ].filter(Boolean).join('\n')
  return {
    outer: reason ? null : items[0]?.ratio ?? null,
    inner: items.length < 2 ? undefined : reason ? null : items[1].ratio,
    reset: reason ? '' : items[0]?.reset ?? '', details,
  }
}
