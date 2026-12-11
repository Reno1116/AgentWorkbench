// 适用场景：用原生下拉框选择表单值。
// 禁止用途：操作菜单或需要搜索的选项列表。
import { forwardRef, type ComponentPropsWithoutRef } from 'react'
import { cn } from '@/lib/cn'

type SelectProps = Omit<ComponentPropsWithoutRef<'select'>, 'size'> & {
  size?: 'sm' | 'md'
}

export const Select = forwardRef<HTMLSelectElement, SelectProps>(function Select(
  { size = 'md', className, ...props }, ref,
) {
  return <select
    ref={ref}
    className={`text-body ${cn(
      'w-full min-w-0 rounded-md border border-line bg-sunken px-2 text-t1 disabled:opacity-50',
      size === 'sm' ? 'h-7' : 'h-8',
      className,
    )}`}
    {...props}
  />
})
