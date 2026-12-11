import { formatCount } from '../../lib/format'
import type { ChangeRecord, PendingAction, RelayState, Room } from '../../types'
import { Button } from '../ui/button'

export function relayPaused(relay?: RelayState) {
  return relay?.status === 'awaiting-user' && relay.reason !== 'awaiting_action'
}

export function changeReviewSummary(change: ChangeRecord, status = change.status) {
  const { review } = change
  if (status === 'applied' || status === 'discarded') return undefined
  if (status === 'reviewing') return `${review?.verdict === 'block' ? '打回返修' : '审核中'} · 第 ${formatCount((review?.round ?? 0) + 1)} 轮`
  if (status === 'needs_human') return review?.verdict === 'block' ? '审核有阻断项，转人工' : '转人工'
  return review?.verdict === 'pass' ? '审核通过' : undefined
}

type TodoProps = {
  room: Room; relay?: RelayState; actions: PendingAction[]; pendingChanges: ChangeRecord[]; locked: boolean
  memberLabel: (id: string) => string
  onRelay: (action: 'continue' | 'stop') => void
  onDecision: (action: PendingAction, decision: 'accept' | 'reject') => void
}

function relaySummary(room: Room, relay?: RelayState) {
  const reasons: Record<string, string> = {
    discussion_limit: `策划讨论已达 ${formatCount(room.discussionMaxRounds ?? 3)} 轮上限，请拍板`,
    max_relay: `自动接力已达 ${formatCount(relay?.maxRelay ?? room.maxRelay ?? 3)} 轮上限`,
    daily_budget: '已达房间今日调用预算',
    turn_limit: '本次自动接力已达调用次数上限',
    turn_cap: '本次自动接力已达调用次数上限',
    continued_one_wave: '手动继续的一轮已完成',
    restarted: '服务重启后已暂停，请发送新消息恢复协作',
  }
  return reasons[relay?.reason ?? ''] ?? '自动接力已暂停'
}

function RelayButtons({ relay, locked, onRelay }: Pick<TodoProps, 'relay' | 'locked' | 'onRelay'>) {
  return <>
    <Button size="sm" disabled={locked || !relay?.pendingWave} onClick={() => onRelay('continue')}>继续一轮</Button>
    <Button size="sm" variant="ghost" disabled={locked} onClick={() => onRelay('stop')}>结束</Button>
  </>
}

function ActionButtons({ action, locked, onDecision }: Pick<TodoProps, 'locked' | 'onDecision'> & { action: PendingAction }) {
  return <>
    <Button size="sm" variant="primary" disabled={locked} onClick={() => onDecision(action, 'accept')}>{action.core ? '确认咨询' : '确认开工'}</Button>
    <Button size="sm" variant="ghost" disabled={locked} onClick={() => onDecision(action, 'reject')}>取消</Button>
  </>
}

export function TodoBar({ room, relay, actions, pendingChanges, locked, memberLabel, onRelay, onDecision, onChanges, changesOpen, revertibleChange }: TodoProps & {
  onChanges: () => void; changesOpen: boolean; revertibleChange?: ChangeRecord
}) {
  const paused = relayPaused(relay)
  const action = actions[0]
  const change = pendingChanges.find(item => item.status === 'needs_human')
    ?? pendingChanges.find(item => item.status === 'awaiting' || item.status === 'reviewing') ?? pendingChanges[0] ?? revertibleChange
  const count = Number(paused) + actions.length + pendingChanges.length
  if (!count && !revertibleChange) return null

  const summary = paused ? relaySummary(room, relay) : action
    ? `${memberLabel(action.fromMemberId)} 请求 ${memberLabel(action.targetMemberId)} ${action.core ? '提供策划意见' : '开工'}`
    : change ? `${memberLabel(change.memberId)} · ${changeReviewSummary(change)
      ?? (change.status === 'awaiting' ? '改动待确认' : change.status === 'verifying' ? '验证中'
        : change.status === 'applied' ? '已合入 · 可回退' : '正在整理改动')}` : '正在整理改动'
  const description = !paused && action ? `${summary}\n${action.task}` : summary

  return <section className="todo-bar" aria-label="房间待办">
    <div className="reading-width todo-inner">
      <i aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-warn" />
      <span className="shrink-0 wb-caption text-t2">{count ? `${formatCount(count)} 项待办` : '改动'}</span>
      <span role="status" className="min-w-0 flex-1 truncate wb-caption" title={description}>
        {summary}{!paused && action && <span className="text-t2"> · {action.task}</span>}
      </span>
      {paused ? <RelayButtons relay={relay} locked={locked} onRelay={onRelay} />
        : action && <ActionButtons action={action} locked={locked} onDecision={onDecision} />}
      <Button size="sm" variant="ghost" aria-controls="workbench-inspector" aria-expanded={changesOpen} onClick={onChanges}>
        {change ? '查看改动 →' : '查看待办 →'}
      </Button>
    </div>
  </section>
}
