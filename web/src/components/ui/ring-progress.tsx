type Ratio = number | null

function color(ratio: number) {
  const low = ratio < .5
  const start = low ? 'danger' : 'warn'
  const end = low ? 'warn' : 'ok'
  return `color-mix(in oklab, var(--color-${start}), var(--color-${end}) ${(low ? ratio : ratio - .5) * 200}%)`
}

function Track({ radius, value }: { radius: number; value: Ratio }) {
  const ratio = value === null || !Number.isFinite(value) ? null : Math.min(1, Math.max(0, value))
  const circle = { cx: 15, cy: 15, r: radius }
  if (ratio === null) return <circle {...circle} stroke="var(--color-t3)" strokeWidth={2} />
  if (!ratio) return <circle {...circle} stroke="var(--color-danger)" strokeWidth={1.5} />
  return <>
    <circle {...circle} stroke="var(--color-line)" />
    <circle {...circle} stroke={color(ratio)} pathLength="1" strokeDasharray={ratio + ' 1'}
      strokeLinecap={ratio === 1 ? 'butt' : 'round'} />
  </>
}

/** null 表示未知，省略 inner 表示只有一个尺度。 */
export function RingProgress({ outer, inner, label }: { outer: Ratio; inner?: Ratio; label: string }) {
  return <svg role="img" aria-label={label} width="30" height="30" viewBox="0 0 30 30"
    fill="none" strokeWidth={3} className="shrink-0">
    <g transform="rotate(-90 15 15)">
      <Track radius={13.5} value={outer} />
      {inner !== undefined && <Track radius={8.5} value={inner} />}
    </g>
  </svg>
}
