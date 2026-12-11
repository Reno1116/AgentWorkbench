import { Slot } from '@radix-ui/react-slot'
import { cva, type VariantProps } from 'class-variance-authority'
import { forwardRef, type ComponentPropsWithoutRef } from 'react'
import { cn } from '@/lib/cn'

export const buttonVariants = cva('inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-sm border border-transparent wb-body disabled:opacity-50', {
  variants: {
    variant: {
      primary: 'bg-accent text-win hover:bg-accent-hi',
      secondary: 'border-line bg-raised text-t1 hover:bg-hover',
      ghost: 'text-t2 hover:bg-hover hover:text-t1',
      danger: 'border-line text-danger hover:bg-hover',
      outline: 'border-line text-t1 hover:bg-hover',
    },
    size: { sm: 'h-6 px-2', md: 'h-7 px-2', lg: 'h-8 px-3', icon: 'size-7' },
  },
  defaultVariants: { variant: 'secondary', size: 'md' },
})

type ButtonProps = ComponentPropsWithoutRef<'button'> & VariantProps<typeof buttonVariants> & { asChild?: boolean }

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { asChild, className, variant, size, type = 'button', ...props }, ref,
) {
  const Component = asChild ? Slot : 'button'
  return <Component ref={ref} type={asChild ? undefined : type} className={cn(buttonVariants({ variant, size }), className)} {...props} />
})
