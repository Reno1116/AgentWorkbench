import { cn } from '@/lib/cn'
import { Button } from './button'

export function Segmented<Value extends string>({ label, value, options, onChange, disabled }: {
  label: string; value: Value; options: readonly { value: Value; label: string }[]; onChange: (value: Value) => void; disabled?: boolean
}) {
  return <div role="group" aria-label={label} className="flex h-8 items-center gap-1 rounded-md border border-line bg-sunken px-1">
    {options.map(option => <Button key={option.value} size="sm" variant="ghost" aria-pressed={value === option.value}
      className={cn('min-w-0 flex-1', value === option.value && 'bg-active text-t1')}
      disabled={disabled} onClick={() => onChange(option.value)}>{option.label}</Button>)}
  </div>
}
