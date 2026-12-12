import type { ChatMessage, RunActivity } from '../types'

// Keep transient snapshots outside RoomDetail. A token should neither advance
// the persisted SSE cursor nor re-render the composer and the entire history.
export function createActivityFeed() {
  const listeners = new Set<() => void>()
  let active: RunActivity[] = []
  function publish(next: RunActivity[]) {
    if (!next.length && !active.length) return
    active = next
    for (const notify of listeners) notify()
  }

  return {
    getSnapshot: () => active,
    subscribe(notify: () => void) {
      listeners.add(notify)
      return () => { listeners.delete(notify) }
    },
    bind(stream: EventSource, signal: AbortSignal, onMessage: (event: { seq: number; message: ChatMessage }) => void) {
      const ended = new Set<string>()
      function finish(runId: string) {
        ended.add(runId)
        if (active.some(run => run.runId === runId)) publish(active.filter(run => run.runId !== runId))
      }
      // On reconnect the server sends a fresh set of active runs after hello.
      stream.addEventListener('hello', () => publish([]), { signal })
      stream.addEventListener('activity', (event: MessageEvent<string>) => {
        const run: RunActivity = JSON.parse(event.data)
        if (!run.runId || ended.has(run.runId)) return
        if (run.closed) return finish(run.runId)
        if (!Array.isArray(run.steps)) return
        const index = active.findIndex(item => item.runId === run.runId)
        const next = active.slice()
        next[index < 0 ? next.length : index] = run
        publish(next)
      }, { signal })
      stream.addEventListener('message', (event: MessageEvent<string>) => {
        const data = JSON.parse(event.data)
        if (data.message.runId) finish(data.message.runId)
        onMessage(data)
      }, { signal })
      signal.addEventListener('abort', () => publish([]), { once: true })
    },
  }
}

export type ActivityFeed = ReturnType<typeof createActivityFeed>
