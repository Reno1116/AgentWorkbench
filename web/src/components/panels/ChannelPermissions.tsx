import { useState } from 'react'
import { checkChannel, saveChannelAccess } from '../../lib/channel-access'
import type { Member, ChannelAccess } from '../../types'
import { Switch } from '../ui/switch'
import { Button } from '../ui/button'

const labels: Record<keyof ChannelAccess, string> = {
  install: '检查安装状态', connect: '允许独立连通性测试', models: '获取模型列表',
  autoCall: '自动调用', relay: '参与自动接力',
}

export function ChannelPermissions({ member, token, refresh, disabled, hasCatalog }: {
  member: Member; token: string; refresh: () => Promise<void>; disabled: boolean; hasCatalog: boolean
}) {
  const [pending, setPending] = useState(false)
  const [result, setResult] = useState('')
  const [error, setError] = useState('')
  const access = member.channelAccess
  if (!access) return null
  const cli = member.kind === 'cli'
  const blocked = member.enabled === false || member.gated
  const busy = disabled || pending
  const fields = (Object.keys(labels) as (keyof ChannelAccess)[]).filter(key =>
    (key !== 'install' || cli) && (key !== 'models' || hasCatalog) && (key !== 'connect' || member.id !== 'galax'))
  async function run(action: () => Promise<string>) {
    setPending(true)
    setError('')
    setResult('')
    try { setResult(await action()) }
    catch (e) { setError(e instanceof Error ? e.message : '渠道操作失败，请重试') }
    finally { setPending(false) }
  }
  function change(key: keyof ChannelAccess, value: boolean) {
    void run(async () => {
      await saveChannelAccess(member.id, token, { [key]: value })
      await refresh()
      return '授权已保存'
    })
  }
  function check(kind: 'install' | 'connect') {
    void run(async () => {
      const answer = await checkChannel(member.id, token, kind)
      if (kind === 'install') return answer.ok ? '本机渠道已就绪，未调用模型' : '未就绪，请检查安装和登录状态'
      if (!answer.ok) throw new Error('未收到完整回复，请检查渠道和模型配置')
      return `已收到模型回复，用时 ${answer.latencyMs} 毫秒`
    })
  }
  return <details className="grid min-w-0 gap-2 wb-caption text-t2">
    <summary className="cursor-pointer">渠道授权与检测 · {blocked ? '不可用' :
      access.autoCall && access.relay ? '允许自动接力' : '转派需确认'}</summary>
    <div className="grid gap-2 pt-2">
      {fields.map(key => <div key={key} className="flex items-center justify-between gap-2">
        <span>{labels[key]}</span>
        <Switch aria-label={`${member.label} ${labels[key]}`} checked={access[key]} disabled={busy || blocked}
          onCheckedChange={value => change(key, value)} />
      </div>)}
      <p>对所有房间立即生效。自动接力和自动审核须同时允许自动调用和接力，并遵守房间设置。手动点名仍可使用已启用的渠道。</p>
      {blocked ? <p className="text-warn">{member.detail || '渠道已停用或门禁已关闭'}</p> : <>
        {cli && !access.install && <p>关闭安装检查后将暂停使用此渠道。</p>}
        {access.connect && member.id !== 'galax' && <p>连通性检测会发送一条独立测试消息，可能消耗额度，不附带房间记录。</p>}
        <div className="flex flex-wrap gap-2">
          {cli && <Button size="sm" disabled={busy || !access.install} onClick={() => check('install')}>检查安装</Button>}
          {member.id !== 'galax' && <Button size="sm" disabled={busy || !access.connect || (cli && !access.install)}
            onClick={() => check('connect')}>测试连通性</Button>}
        </div>
      </>}
      {(pending || result) && <p role="status">{pending ? '处理中…' : result}</p>}
      {error && <p role="alert" className="text-danger">{error}</p>}
    </div>
  </details>
}
