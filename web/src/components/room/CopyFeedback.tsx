import { useLayoutEffect, useRef, useState } from 'react'
import { Badge } from '../ui/badge'

type Feedback = { id: number; ok: boolean }

export function useCopyFeedback() {
  const [feedback, setFeedback] = useState<Feedback>()
  const sequence = useRef(0)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  function clearTimer() {
    clearTimeout(timer.current)
    timer.current = undefined
  }

  useLayoutEffect(() => () => {
    sequence.current++
    clearTimer()
  }, [])

  async function copy(write: () => Promise<void>) {
    const id = ++sequence.current
    clearTimer()
    setFeedback(undefined)
    let ok = true
    try {
      await write()
    } catch {
      ok = false
    }
    // A newer copy or room unmount invalidates both responses and timers.
    if (id !== sequence.current) return
    setFeedback({ id, ok })
    timer.current = setTimeout(() => {
      if (id === sequence.current) setFeedback(undefined)
    }, 2000)
  }

  return { feedback, copy }
}

export function CopyFeedback({ feedback }: { feedback?: Feedback }) {
  return <div role="status" aria-atomic="true"
    className="pointer-events-none absolute inset-x-0 bottom-12 z-10 flex justify-center">
    {feedback && <Badge key={feedback.id} variant={feedback.ok ? 'ok' : 'danger'}
      className="whitespace-nowrap border border-line bg-raised px-2 py-1">
      {feedback.ok ? '已复制' : '复制失败'}
    </Badge>}
  </div>
}
