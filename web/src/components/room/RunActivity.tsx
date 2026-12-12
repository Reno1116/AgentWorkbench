import { useEffect, useState, useSyncExternalStore } from 'react'
import type { ActivityStep, Member, RunActivity } from '../../types'
import type { ActivityFeed } from '../../lib/activity-feed'
import { AccountBadge, Avatar, memberName } from '../Identity'
import { formatTime } from '../../lib/format'
import '../../styles/run-activity.css'

function duration(ms: number) {
  const seconds = Math.max(0, ms) / 1000
  if (seconds < 1) return '< 1 秒'
  if (seconds < 60) return Math.floor(seconds) + ' 秒'
  return Math.floor(seconds / 60) + ' 分 ' + Math.floor(seconds % 60) + ' 秒'
}

function Step({ step, now }: { step: ActivityStep; now?: number }) {
  if (step.kind === 'text') return <div className="plain-message">{step.text}</div>
  const running = now !== undefined && step.endMs === undefined && !step.failed
  const end = step.endMs ?? now
  const label = step.kind === 'thinking' ? (running ? '正在思考' : '思考') : step.label || '工具调用'
  const status = step.failed ? '失败' : running ? '执行中' : step.endMs !== undefined ? '已完成' : '已结束'
  const summary = <>
    <span>{label}</span>
    {step.kind === 'tool' && <span className="run-state" data-failed={step.failed}>{status}</span>}
    {end !== undefined && <span className="run-time">{duration(end - step.elapsedMs)}</span>}
  </>
  return <div className="run-step" data-running={running}>
    {step.kind === 'tool' && step.detail
      ? <details><summary>{summary}</summary><pre>{step.detail}</pre></details>
      : summary}
  </div>
}

function Steps({ steps, now }: { steps: ActivityStep[]; now?: number }) {
  return <div className="run-steps">
    {steps.map((step, index) => <Step key={step.id ?? index} step={step} now={now} />)}
  </div>
}

export function CompletedSteps({ steps }: { steps: ActivityStep[] }) {
  return <details className="run-trace">
    <summary>执行过程 · {steps.length} 条</summary>
    <Steps steps={steps} />
  </details>
}

function ActiveRun({ run, member }: { run: RunActivity; member?: Member }) {
  const [clock, setClock] = useState(Date.now)
  useEffect(() => {
    const timer = window.setInterval(() => setClock(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])
  const elapsed = clock - Date.parse(run.startedAt)
  return <article className="message message-member" data-vendor={member?.vendor} aria-live="off">
    <Avatar id={run.memberId} accountKind={member?.accountKind} vendor={member?.vendor} src={member?.avatar} />
    <div className="message-content">
      <div className="message-byline">
        <strong>{memberName(member, run.memberLabel || run.memberId)}</strong>
        <AccountBadge kind={member?.accountKind} />
        <time dateTime={run.startedAt}>{formatTime(run.startedAt)}</time>
        <span className="run-progress">进行中 · {duration(elapsed)}</span>
      </div>
      <Steps steps={run.steps} now={elapsed} />
    </div>
  </article>
}

export function ActiveRuns({ feed, directory }: { feed: ActivityFeed; directory: Map<string, Member> }) {
  const runs = useSyncExternalStore(feed.subscribe, feed.getSnapshot, feed.getSnapshot)
  return runs.map(run => <ActiveRun key={run.runId} run={run} member={directory.get(run.memberId)} />)
}
