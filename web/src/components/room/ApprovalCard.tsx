import { useEffect, useRef, useState } from 'react'
import { ApiError, replayApproval, resolveApproval } from '../../api'
import type { ApprovalDecision, ApprovalRecord } from '../../types'
import { Badge } from '../ui/badge'
import { Button } from '../ui/button'
import { Card } from '../ui/card'

const decisionLabels: Record<ApprovalRecord['decision'], string> = {
  pending: '等待审批', allow: '已允许', deny: '已拒绝', allow_session: '本会话已放行',
  expired: '已超时 · 自动拒绝', superseded: '已失效', replayed: '已提交重放',
}

export function ApprovalCard({ approval, member, token, locked, fullTier, refresh, onResult }: {
  approval: ApprovalRecord; member: string; token: string; locked: boolean; fullTier: boolean
  refresh: () => Promise<void>; onResult: (approval: ApprovalRecord) => void
}) {
  const [session, setSession] = useState(false)
  const [ackR6, setAckR6] = useState(false)
  const [now, setNow] = useState(Date.now)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const inFlight = useRef(false)
  const { id, roomId, deadlineAt, decision, tier, tool } = approval
  const deadline = typeof deadlineAt === 'string' ? Date.parse(deadlineAt) : deadlineAt
  const remaining = deadline !== undefined && Number.isFinite(deadline)
    ? Math.max(0, Math.ceil((deadline - now) / 1000)) : undefined
  const pending = decision === 'pending'
  const expired = decision === 'expired'
  const hardBlocked = approval.actor === 'policy:hardblock' || /^R[1-7]$/i.test(approval.rule ?? '')
  const requiresAckR6 = approval.rule === 'R6' && tier === 'full'
  const canAllow = hardBlocked ? requiresAckR6 && fullTier && ackR6 : true
  const canAllowSession = tier === 'auto' && !hardBlocked && approval.kind === 'tool_call'

  useEffect(() => {
    if (!pending || deadline === undefined || !Number.isFinite(deadline)) return
    const tick = () => setNow(Date.now())
    const timer = window.setInterval(tick, 1000)
    tick()
    return () => window.clearInterval(timer)
  }, [pending, deadline])

  async function submit(action: ApprovalDecision | 'replay') {
    if (locked || inFlight.current) return
    if (action === 'replay' ? !expired : !pending || (deadline !== undefined && Date.now() >= deadline)) return
    if (action === 'allow_session' && !canAllowSession) return
    if (action === 'allow' && !canAllow) return
    inFlight.current = true
    setSubmitting(true)
    setError('')
    try {
      const result = action === 'replay' ? await replayApproval(roomId, id, token)
        : await resolveApproval(roomId, id, token, {
          decision: action, ...(action === 'allow' && requiresAckR6 ? { ackR6: true } : {}),
        })
      onResult(result.approval)
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 409) {
        const changed = failure.code === 'fingerprint_changed' || /fingerprint_changed|指纹/.test(failure.message)
        setError(action === 'replay' && changed
          ? '工作区指纹已变更，无法重放原请求。请让成员重新发起审批。'
          : failure.message || '审批状态已变更，请查看最新状态。')
        await refresh()
      } else {
        setError(failure instanceof Error ? failure.message : '审批操作失败，请重试')
      }
    } finally {
      inFlight.current = false
      setSubmitting(false)
    }
  }

  if (!pending && !expired) return <p className="px-1 wb-caption text-t2">
    {member} · {tool.name} · {decisionLabels[decision]}
  </p>

  return <Card className="grid gap-2" aria-label={approval.kind === 'changeset_merge' ? '改动合入审批' : '工具调用审批'}>
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 wrap-anywhere">
      <strong className="wb-title-md">{member} · {tool.name}</strong>
      <Badge variant={tool.risk ? 'warn' : 'neutral'}>{tool.risk ? `风险 ${tool.risk}` : '风险未标注'}</Badge>
      <Badge variant={expired ? 'warn' : 'info'}>{decisionLabels[decision]}</Badge>
      {pending && remaining !== undefined && <span className="wb-caption tabular-nums text-t2">
        {remaining > 0 ? `剩余 ${remaining} 秒` : '等待服务器确认超时'}
      </span>}
    </div>
    {(tool.command || tool.target) && <pre tabIndex={0} aria-label={tool.command ? '完整命令' : '目标路径'}
      className="max-h-40 overflow-auto rounded-md bg-sunken p-2 font-mono wb-caption whitespace-pre-wrap wrap-anywhere">
      <code>{tool.command || tool.target}</code>
    </pre>}
    {error && <p role="alert" className="wb-caption text-danger wrap-anywhere">{error}</p>}
    <div className="flex flex-wrap items-center gap-2">
      {pending && requiresAckR6 && <label className="inline-flex items-center gap-1 wb-caption text-warn">
        <input type="checkbox" checked={ackR6} disabled={locked || submitting || remaining === 0 || !fullTier}
          onChange={event => setAckR6(event.target.checked)} />
        确认本次修改控制配置（R6）
      </label>}
      {pending && canAllowSession && <label className="inline-flex items-center gap-1 wb-caption text-t2">
        <input type="checkbox" checked={session} disabled={locked || submitting || remaining === 0}
          onChange={event => setSession(event.target.checked)} />
        本会话同类命令放行
      </label>}
      {pending ? <>
        <Button size="sm" variant="primary" disabled={locked || submitting || remaining === 0 || !canAllow}
          onClick={() => void submit(canAllowSession && session ? 'allow_session' : 'allow')}>允许</Button>
        <Button size="sm" disabled={locked || submitting || remaining === 0} onClick={() => void submit('deny')}>拒绝</Button>
      </> : <Button size="sm" disabled={locked || submitting} onClick={() => void submit('replay')}>追认重放</Button>}
    </div>
  </Card>
}
