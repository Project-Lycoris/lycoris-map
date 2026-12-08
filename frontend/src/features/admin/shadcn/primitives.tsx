import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode } from 'react'
import { cn } from '@/shared/lib/cn'

export function Card({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
    return (
        <div
            className={cn(
                'rounded-xl border border-[var(--sa-border)] bg-[var(--sa-card)] text-[var(--sa-card-foreground)] shadow-xs',
                className,
            )}
            {...props}
        />
    )
}

export function CardHeader({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
    return <div className={cn('flex flex-col space-y-1.5 p-5 pb-3', className)} {...props} />
}

export function CardTitle({ className, ...props }: HTMLAttributes<HTMLHeadingElement>) {
    return (
        <h3
            className={cn('text-sm font-semibold leading-none tracking-tight', className)}
            {...props}
        />
    )
}

export function CardDescription({ className, ...props }: HTMLAttributes<HTMLParagraphElement>) {
    return <p className={cn('text-xs text-[var(--sa-muted-foreground)]', className)} {...props} />
}

export function CardContent({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
    return <div className={cn('p-5 pt-0', className)} {...props} />
}

type BadgeVariant = 'default' | 'secondary' | 'outline' | 'destructive'

export function Badge({
    className,
    variant = 'secondary',
    ...props
}: HTMLAttributes<HTMLSpanElement> & { variant?: BadgeVariant }) {
    const styles: Record<BadgeVariant, string> = {
        default: 'border-transparent bg-[var(--sa-primary)] text-[var(--sa-primary-foreground)]',
        secondary:
            'border-transparent bg-[var(--sa-secondary)] text-[var(--sa-secondary-foreground)]',
        outline: 'border-[var(--sa-border)] text-[var(--sa-foreground)]',
        destructive:
            'border-transparent bg-[var(--sa-destructive)] text-[var(--sa-destructive-foreground)]',
    }
    return (
        <span
            className={cn(
                'inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-medium transition-colors',
                styles[variant],
                className,
            )}
            {...props}
        />
    )
}

type ButtonVariant = 'default' | 'secondary' | 'outline' | 'ghost' | 'destructive'
type ButtonSize = 'default' | 'sm' | 'icon'

export function ShadcnButton({
    className,
    variant = 'default',
    size = 'default',
    type = 'button',
    ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
    variant?: ButtonVariant
    size?: ButtonSize
    children?: ReactNode
}) {
    const variantStyles: Record<ButtonVariant, string> = {
        default:
            'bg-[var(--sa-primary)] text-[var(--sa-primary-foreground)] hover:opacity-90 border-transparent',
        secondary:
            'bg-[var(--sa-secondary)] text-[var(--sa-secondary-foreground)] hover:bg-[var(--sa-accent)] border-transparent',
        outline:
            'border-[var(--sa-border)] bg-[var(--sa-background)] text-[var(--sa-foreground)] hover:bg-[var(--sa-accent)]',
        ghost: 'border-transparent bg-transparent text-[var(--sa-foreground)] hover:bg-[var(--sa-accent)]',
        destructive:
            'bg-[var(--sa-destructive)] text-[var(--sa-destructive-foreground)] hover:opacity-90 border-transparent',
    }
    const sizeStyles: Record<ButtonSize, string> = {
        default: 'h-9 px-4 py-2 text-sm',
        sm: 'h-8 rounded-md px-3 text-xs',
        icon: 'h-9 w-9 p-0',
    }
    return (
        <button
            type={type}
            className={cn(
                'inline-flex cursor-pointer items-center justify-center gap-2 rounded-lg border font-medium whitespace-nowrap transition-all disabled:pointer-events-none disabled:opacity-50',
                variantStyles[variant],
                sizeStyles[size],
                className,
            )}
            {...props}
        />
    )
}

export function Separator({
    className,
    orientation = 'horizontal',
}: {
    className?: string
    orientation?: 'horizontal' | 'vertical'
}) {
    return (
        <div
            role="separator"
            aria-orientation={orientation}
            className={cn(
                'shrink-0 bg-[var(--sa-border)]',
                orientation === 'vertical' ? 'h-5 w-px' : 'h-px w-full',
                className,
            )}
        />
    )
}

export function Skeleton({ className }: { className?: string }) {
    return <div className={cn('animate-pulse rounded-md bg-[var(--sa-muted)]', className)} />
}
