import { flushSync } from 'react-dom'
import { requestUpdate, updateLabels, useDesktopUpdate } from '../../lib/desktop-update'
import { Button } from '../ui/button'
import { SettingsRow, SettingsSection } from '../ui/settings-section'
import { StatusPill } from '../ui/status-pill'

export function DesktopUpdateSettings({ busy, unsaved, dismiss }: {
  busy: boolean; unsaved: boolean; dismiss: () => void
}) {
  const status = useDesktopUpdate()
  if (!status) return null
  const { state, branch, upstream, ahead, behind, checkedAt, reason, canApply } = status
  const working = state === 'checking' || state === 'applying'
  const blocked = busy || unsaved || working || !canApply
  const time = checkedAt && new Date(checkedAt)
  const tone = state === 'current' ? 'ok' : state === 'failed' || state === 'offline' ? 'danger'
    : working || state === 'behind' ? 'info' : 'warn'

  function apply() {
    if (blocked) return
    // The desktop checks for open dialogs before switching. Never bypass its draft protection.
    flushSync(dismiss)
    if (!document.querySelector('dialog[open], [role="dialog"]')) requestUpdate('apply')
  }

  return <SettingsSection title="工作台更新" action={<span role="status">
    <StatusPill tone={tone}>{updateLabels[state]}</StatusPill>
  </span>}>
    <SettingsRow title={<span className="wrap-anywhere">{branch || (state === 'checking' ? '正在读取分支' : '当前分支未知')}{upstream && ' → ' + upstream}</span>}
      description={upstream && !working && state !== 'offline' && state !== 'failed' &&
        <>本地领先 {ahead} 个提交，落后 {behind} 个提交</>}>
      {reason && state !== 'behind' && <p className="wrap-anywhere text-caption text-t2">{reason}</p>}
      {unsaved && canApply && <p className="text-caption text-warn">请先保存设置，再更新工作台</p>}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {time && Number.isFinite(time.getTime()) && <span className="mr-auto text-caption text-t2">
          上次检查 {time.toLocaleString('zh-CN', { hour12: false })}
        </span>}
        <Button size="sm" disabled={busy || working} onClick={() => requestUpdate('check')}>
          {state === 'checking' ? '检查中…' : '检查更新'}
        </Button>
        <Button size="sm" variant="primary" disabled={blocked} onClick={apply}>
          {state === 'applying' ? '更新中…' : state === 'failed' && canApply ? '重试更新' : '立即更新'}
        </Button>
      </div>
    </SettingsRow>
  </SettingsSection>
}
