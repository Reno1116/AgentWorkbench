import { useSyncExternalStore } from 'react'

export const updateLabels = {
  checking: '正在检查更新', current: '已是最新版本', behind: '发现更新',
  ahead: '有未推送的提交', diverged: '分支存在分歧', dirty: '有本地改动',
  noUpstream: '未关联远端分支', offline: '无法连接远端', applying: '正在更新', failed: '更新未完成',
} as const

type UpdateStatus = {
  type: 'update:status'
  state: keyof typeof updateLabels
  branch: string
  upstream?: string
  ahead: number
  behind: number
  dirty: boolean
  canApply: boolean
  reason?: string
  checkedAt?: string
}

type Host = {
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void
  postMessage(message: { type: 'update:status' | 'update:check' | 'update:apply' }): void
}

const listeners = new Set<() => void>()
let snapshot: UpdateStatus | undefined
let timer: ReturnType<typeof setTimeout> | undefined

function host() {
  return (globalThis as { chrome?: { webview?: Host } }).chrome?.webview
}

function publish(status: UpdateStatus) {
  clearTimeout(timer)
  snapshot = status
  if (status.state === 'checking' || status.state === 'applying') {
    timer = setTimeout(() => fail('桌面端暂未响应，请查看托盘服务详情或重新检查'), status.state === 'checking' ? 25000 : 600000)
  }
  listeners.forEach(update => update())
}

function fail(reason: string) {
  publish({ type: 'update:status', branch: '', ahead: 0, behind: 0, dirty: false, state: 'failed', reason, canApply: false })
}

function receive({ data }: MessageEvent) {
  if (data?.type !== 'update:status' || !Object.hasOwn(updateLabels, data.state) ||
    typeof data.branch !== 'string' || typeof data.canApply !== 'boolean' || typeof data.dirty !== 'boolean' ||
    !Number.isSafeInteger(data.ahead) || !Number.isSafeInteger(data.behind) ||
    [data.upstream, data.reason, data.checkedAt].some(value => value != null && typeof value !== 'string')) return
  publish(data)
}

export function subscribeDesktopUpdate(update: () => void) {
  const bridge = host()
  if (!bridge) return () => {}
  listeners.add(update)
  if (listeners.size === 1) {
    bridge.addEventListener('message', receive)
    try { bridge.postMessage({ type: 'update:status' }) }
    catch { fail('无法读取桌面端状态，请重新检查') }
  }
  return () => {
    listeners.delete(update)
    if (!listeners.size) {
      bridge.removeEventListener('message', receive)
      clearTimeout(timer)
      snapshot = undefined
    }
  }
}

const read = () => snapshot
export const useDesktopUpdate = () => useSyncExternalStore(subscribeDesktopUpdate, read, read)

export function requestUpdate(action: 'check' | 'apply') {
  const bridge = host()
  if (!bridge || !snapshot || snapshot.state === 'checking' || snapshot.state === 'applying') return
  if (action === 'apply' && !snapshot.canApply) return
  publish({ ...snapshot, state: action === 'check' ? 'checking' : 'applying', canApply: false, reason: undefined })
  try { bridge.postMessage({ type: action === 'check' ? 'update:check' : 'update:apply' }) }
  catch { fail('未能发送请求，请重新检查') }
}
