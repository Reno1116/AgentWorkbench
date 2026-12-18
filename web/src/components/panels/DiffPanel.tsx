import { useEffect, useRef, useState } from 'react'
import { decideChange, getChangeDiff, revertChange } from '../../api'
import { formatCount } from '../../lib/format'
import type { ChangeDiff, ChangeRecord, PendingAction, RelayState, Room } from '../../types'
import { changeReviewSummary, relayPaused } from '../room/TodoBar'
import { Button } from '../ui/button'
import { EmptyState } from '../ui/empty-state'

const changeLabels: Record<ChangeRecord['status'], string> = {
  preparing: '准备中', awaiting: '待确认', applied: '已应用', discarded: '已丢弃', stale: '已失效', too_large: '超出上限', ignored_only: '仅忽略文件',
  reviewing: '审核中', needs_human: '转人工', verifying: '验证中', reverted: '已回退',
}
const changeLabel = (change: ChangeRecord, status = change.status) =>
  status === 'applied' && change.auto ? '已合入 · 可回退' : changeLabels[status]

type TodoProps = {
  room: Room; relay?: RelayState; actions: PendingAction[]; pendingChanges: ChangeRecord[]; locked: boolean
  memberLabel: (id: string) => string
  onRelay: (action: 'continue' | 'stop') => void
  onDecision: (action: PendingAction, decision: 'accept' | 'reject') => void
}

function relaySummary(room: Room, relay?: RelayState) {
  const reasons: Record<string, string> = {
    max_relay: `自动接力已达 ${formatCount(relay?.maxRelay ?? room.maxRelay ?? 3)} 轮上限`,
    daily_budget: '已达房间今日调用预算',
    turn_limit: '本次自动接力已达调用次数上限',
    turn_cap: '本次自动接力已达调用次数上限',
    continued_one_wave: '手动继续的一轮已完成',
    restarted: '服务重启后已暂停，请发送新消息恢复协作',
    discussion_limit: `策划讨论已达 ${formatCount(room.discussionMaxRounds ?? 3)} 轮上限，请拍板`,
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
    <Button size="sm" variant="primary" disabled={locked} onClick={() => onDecision(action, 'accept')}>确认开工</Button>
    <Button size="sm" variant="ghost" disabled={locked} onClick={() => onDecision(action, 'reject')}>取消</Button>
  </>
}

function DiffText({ diff }: { diff: string }) {
  const groups: { tone: string; lines: string[] }[] = []
  let inHunk = false
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) inHunk = false
    if (line.startsWith('@@')) inHunk = true
    const tone = inHunk && line.startsWith('+') ? 'bg-[#30d1581f]'
      : inHunk && line.startsWith('-') ? 'bg-[#ff453a1f]' : ''
    const previous = groups.at(-1)
    if (previous?.tone === tone) previous.lines.push(line)
    else groups.push({ tone, lines: [line] })
  }
  return <pre tabIndex={0} aria-label="Unified Diff" className="mt-1 max-h-80 overflow-auto rounded-md bg-sunken p-2 font-mono wb-caption tabular-nums">
    {groups.map(({ tone, lines }, index) => <span key={index} className={'block w-max min-w-full ' + tone}>
      {lines.join('\n') || ' '}
    </span>)}
  </pre>
}

function Counts({ added = 0, removed = 0 }: { added?: number; removed?: number }) {
  return <span className="shrink-0 wb-caption tabular-nums"><span className="text-ok">+{formatCount(added)}</span>
    {' / '}<span className="text-danger">−{formatCount(removed)}</span></span>
}

type DiffPanelProps = TodoProps & { token: string; recentChanges: ChangeRecord[]; error: string }

type ChangeView = {
  preview?: ChangeDiff; loading?: boolean; previewError?: string
  decided?: ChangeRecord['status']; submitting?: boolean; decisionError?: string
}

export function DiffPanel({ room, relay, actions, pendingChanges, recentChanges, locked, memberLabel, onRelay, onDecision, token, error }: DiffPanelProps) {
  const [selectedId, select] = useState<string>()
  const [views, setViews] = useState<Record<string, ChangeView>>({})
  const details = useRef<HTMLElement>(null)
  const selected = [...pendingChanges, ...recentChanges].find(change => change.changeId === selectedId)
  const viewKey = selected && `${selected.changeId}:${selected.review?.round ?? 0}`
  const { preview, loading, previewError, submitting, decided, decisionError } = viewKey ? views[viewKey] ?? {} : {}
  const status = decided ?? selected?.status
  const canDecide = status === 'awaiting' || status === 'needs_human'
  const canDiscard = canDecide || status === 'ignored_only'
  const canRevert = status === 'applied' && selected?.auto === true
  const review = status === 'applied' || status === 'discarded' ? undefined : selected?.review
  const blockers = review?.blockers ?? []
  const canPreview = status && !['preparing', 'discarded', 'too_large', 'ignored_only'].includes(status)
  const paused = relayPaused(relay)

  useEffect(() => { if (selectedId) details.current?.scrollIntoView({ block: 'nearest' }) }, [selectedId])

  function updateView(id: string, patch: ChangeView) {
    setViews(current => ({ ...current, [id]: { ...current[id], ...patch } }))
  }

  async function loadPreview() {
    if (!selected || !viewKey || !canPreview || loading || preview) return
    updateView(viewKey, { loading: true, previewError: '' })
    try { updateView(viewKey, { preview: await getChangeDiff(room.id, selected.changeId, token) }) }
    catch (failure) { updateView(viewKey, { previewError: failure instanceof Error ? failure.message : '无法加载 Diff' }) }
    finally { updateView(viewKey, { loading: false }) }
  }

  async function decide(decision: 'apply' | 'discard' | 'revert') {
    const allowed = decision === 'revert' ? canRevert : decision === 'discard' ? canDiscard : canDecide
    if (!selected || !viewKey || !allowed || submitting || locked) return
    updateView(viewKey, { submitting: true, decisionError: '' })
    try {
      const { change } = await (decision === 'revert' ? revertChange(room.id, selected.changeId, token)
        : decideChange(room.id, selected.changeId, token, decision))
      updateView(viewKey, { decided: change.status })
    }
    catch (failure) {
      const message = failure instanceof Error ? failure.message : '无法处理改动'
      updateView(viewKey, { decisionError: message.includes('主工作区冲突') ? message + '，已拒绝应用。' : message })
    } finally { updateView(viewKey, { submitting: false }) }
  }

  function changeList(title: string, changes: ChangeRecord[]) {
    if (!changes.length) return null
    return <section>
      <h3 className="wb-title-md">{title}</h3>
      <ul className="divide-y divide-line">
        {changes.map(change => <li key={change.changeId}>
          <Button variant="ghost" size="lg" className="w-full min-w-0 justify-between px-1 text-t1 aria-pressed:bg-active"
            disabled={submitting} aria-pressed={selected?.changeId === change.changeId}
            onClick={() => select(selected?.changeId === change.changeId ? undefined : change.changeId)}>
            <span className="min-w-0 truncate">{memberLabel(change.memberId)}</span>
            <span className="ml-auto shrink-0 wb-caption text-t2">{changeLabel(change)}</span>
            <Counts added={change.added} removed={change.removed} />
          </Button>
        </li>)}
      </ul>
    </section>
  }

  if (!paused && !actions.length && !pendingChanges.length && !recentChanges.length && !error) {
    return <EmptyState variant="no-messages" className="flex-1" title="暂无待办或改动" description="开工请求、暂停的接力和文件改动会显示在这里。" />
  }

  return <>
    <div className="min-h-0 flex-1 space-y-3 overflow-auto overscroll-contain p-3 wrap-anywhere">
      {error && <p role="alert" className="wb-caption text-danger">{error}</p>}
      {paused && <section className="grid gap-2 border-b border-line pb-2">
        <h3 className="wb-title-md">{relaySummary(room, relay)}</h3>
        <div className="flex gap-1"><RelayButtons relay={relay} locked={locked} onRelay={onRelay} /></div>
      </section>}
      {actions.length > 0 && <section>
        <h3 className="wb-title-md">待确认开工</h3>
        <ul className="divide-y divide-line">
          {actions.map(action => <li key={action.actionId} className="grid gap-1 py-2">
            <strong>{memberLabel(action.fromMemberId)} 请求 {memberLabel(action.targetMemberId)} 开工</strong>
            <p className="whitespace-pre-wrap text-t2">{action.task}</p>
            <div className="flex gap-1"><ActionButtons action={action} locked={locked} onDecision={onDecision} /></div>
          </li>)}
        </ul>
      </section>}
      {changeList('待确认改动', pendingChanges)}
      {changeList('历史改动', recentChanges)}
      {selected && status && <section ref={details} aria-label="改动详情" className="min-w-0 space-y-2 border-t border-line pt-2">
        <header className="flex flex-wrap items-center gap-x-2">
          <h3 className="wb-title-md">{memberLabel(selected.memberId)} 的改动</h3>
          <span className="wb-caption text-t2">{changeLabel(selected, status)}</span>
          <span className="wb-caption tabular-nums text-t2">{status === 'ignored_only'
            ? `${formatCount(selected.ignoredPaths?.length ?? 0)} 项忽略`
            : `${formatCount(selected.files?.length ?? 0)}${status === 'too_large' && selected.files?.length === 200 ? '+' : ''} 个文件`}</span>
        </header>
        {canDecide && selected.autoMergeReason && <p className="wb-caption text-t2">需人工确认 · {selected.autoMergeReason}</p>}
        {status === 'applied' && selected.suggestedCommit && <div className="space-y-1">
          <h4 className="wb-caption">建议本地提交信息</h4>
          <code className="block rounded-md bg-sunken p-2 font-mono wb-caption">{selected.suggestedCommit}</code>
          <p className="wb-caption text-t2">仅供本地提交参考。提交和推送均由你决定。</p>
        </div>}
        {canDecide && selected.conflict && <div className="space-y-1 wb-caption">
          <h4 className="text-warn">自动落地暂停</h4>
          <p>{selected.conflict.reason}</p>
          {!!selected.conflict.files?.length && <ul aria-label="冲突文件" className="list-disc pl-5 font-mono">
            {selected.conflict.files.map(file => <li key={file}>{file}</li>)}
          </ul>}
          {!!selected.conflict.options?.length && <ol aria-label="建议处理方案" className="list-decimal pl-5">
            {selected.conflict.options.map(option => <li key={option}>{option}</li>)}
          </ol>}
        </div>}
        <div data-slot="m3-review-status" className="wb-caption tabular-nums text-t2"
          hidden={!review && status !== 'reviewing' && status !== 'needs_human'}>
          {changeReviewSummary(selected, status)}
          {review?.reason && <p>{review.reason}</p>}
          {blockers.slice(0, 3).map(({ file, line, message }, index) =>
            <p key={index} className="truncate" title={message}>{file}:{formatCount(line)} · {message}</p>)}
          {blockers.length > 3 && <p>共 {formatCount(blockers.length)} 项阻断</p>}
        </div>
        <ul className="max-h-40 divide-y divide-line overflow-auto">
          {selected.files?.map(file => <li key={file.path} className="flex justify-between gap-2 py-1 wb-caption">
            <span className="min-w-0 wrap-anywhere">{file.path}</span><Counts added={file.added} removed={file.removed} />
          </li>)}
        </ul>
        {status === 'ignored_only' ? <div className="space-y-1">
          <p className="wb-caption text-warn wrap-anywhere">
            {selected.limitReason ?? '仅包含被 .gitignore 忽略的文件'}。无法直接合入。请在临时工作区按编号 {selected.changeId} 找回，或在下方丢弃清理。
          </p>
          {selected.ignoredPaths?.length ? <ul className="max-h-32 divide-y divide-line overflow-auto">
            {selected.ignoredPaths.map(path => <li key={path} className="py-1 wb-caption text-t2 wrap-anywhere">{path}</li>)}
          </ul> : null}
        </div> : status === 'too_large' ? <p className="wb-caption text-warn wrap-anywhere">
          {selected.limitReason
            ? `${selected.limitReason}。无法直接合入。请在临时工作区按编号 ${selected.changeId} 找回改动并拆分。删除会话会清理该目录。`
            : '旧记录未保存完整补丁，无法直接合入。请从原会话找回改动。'}
        </p> : canPreview ? <details key={viewKey} onToggle={event => { if (event.currentTarget.open) void loadPreview() }}>
          <summary className="w-fit wb-caption text-accent-hi">查看 Diff</summary>
          {loading && <p role="status" className="wb-caption text-t2">加载中…</p>}
          {previewError && <div className="mt-1 flex flex-wrap items-center gap-2">
            <p role="alert" className="wb-caption text-danger">{previewError}</p>
            <Button size="sm" onClick={() => void loadPreview()}>重试</Button>
          </div>}
          {preview && <>
            {preview.truncated && <p className="wb-caption text-warn">仅预览前 512 KiB，合入时使用完整补丁{selected.patchBytes ? `（${(selected.patchBytes / 1048576).toFixed(2)} MiB）` : null}</p>}
            <DiffText diff={preview.diff} />
          </>}
        </details> : <p className="wb-caption text-t2">当前状态无法预览补丁</p>}
      </section>}
    </div>
    {(canDiscard || canRevert) && <footer className="shrink-0 border-t border-line bg-raised p-3">
      {decisionError && <p role="alert" className="mb-2 wb-caption text-danger wrap-anywhere">{decisionError}</p>}
      <div className="flex justify-end gap-2">
        {canRevert ? <Button disabled={submitting || locked} onClick={() => void decide('revert')}>回退已合入改动</Button> : <>
          <Button size="lg" disabled={submitting || locked} onClick={() => void decide('discard')}>丢弃</Button>
          {canDecide && <Button size="lg" variant="primary" disabled={submitting || locked} onClick={() => void decide('apply')}>人工确认合入</Button>}
        </>}
      </div>
    </footer>}
  </>
}
