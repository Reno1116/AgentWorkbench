export { date as formatDate } from '../types'

const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const number = new Intl.NumberFormat('zh-CN')

export function formatTime(value?: string | null) {
  if (!value || !Number.isFinite(Date.parse(value))) return ''
  return clock.format(new Date(value))
}

export function formatCount(value: number) {
  return number.format(value)
}
