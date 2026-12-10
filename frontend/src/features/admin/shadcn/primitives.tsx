import {
    forwardRef,
    type ButtonHTMLAttributes,
    type HTMLAttributes,
    type InputHTMLAttributes,
    type ReactNode,
    type SelectHTMLAttributes,
    type TableHTMLAttributes,
    type TdHTMLAttributes,
    type TextareaHTMLAttributes,
    type ThHTMLAttributes,
} from 'react'
import { ChevronDown } from 'lucide-react'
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
    return (
        <div className={cn('flex flex-col space-y-1.5 p-4 sm:p-5 sm:pb-3', className)} {...props} />
    )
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
    return <div className={cn('p-4 pt-0 sm:p-5 sm:pt-0', className)} {...props} />
}

export function CardFooter({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
    return (
        <div
            className={cn(
                'flex flex-wrap items-center gap-2 border-t border-[var(--sa-border)] px-4 py-3 sm:px-5',
                className,
            )}
            {...props}
        />
    )
}

type BadgeVariant = 'default' | 'secondary' | 'outline' | 'destructive' | 'success' | 'warning'

export function Badge({
    className,
    variant = 'secondary',
    ...props
}: HTMLAttributes<HTMLSpanElement> & { variant?: BadgeVariant }) {
    const styles: Record<BadgeVariant, string> = {
        default: 'border-transparent bg-[var(--sa-primary)] text-[var(--sa-primary-foreground)]',
        secondary:
            'border-transparent bg-[var(--sa-secondary)] text-[var(--sa-secondary-foreground)]',
        outline: 'border-[var(--sa-border)] bg-transparent text-[var(--sa-foreground)]',
        destructive:
            'border-[var(--sa-destructive-border)] bg-[var(--sa-destructive-soft)] text-[var(--sa-destructive-text)]',
        success:
            'border-[var(--sa-success-border)] bg-[var(--sa-success-soft)] text-[var(--sa-success-text)]',
        warning:
            'border-[var(--sa-warning-border)] bg-[var(--sa-warning-soft)] text-[var(--sa-warning-text)]',
    }
    return (
        <span
            className={cn(
                'inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs font-medium whitespace-nowrap transition-colors',
                styles[variant],
                className,
            )}
            {...props}
        />
    )
}

type ButtonVariant = 'default' | 'secondary' | 'outline' | 'ghost' | 'destructive'
type ButtonSize = 'default' | 'sm' | 'xs' | 'icon'

export const ShadcnButton = forwardRef<
    HTMLButtonElement,
    ButtonHTMLAttributes<HTMLButtonElement> & {
        variant?: ButtonVariant
        size?: ButtonSize
        children?: ReactNode
    }
>(function ShadcnButton(
    { className, variant = 'default', size = 'default', type = 'button', ...props },
    ref,
) {
    const variantStyles: Record<ButtonVariant, string> = {
        default:
            'bg-[var(--sa-primary)] text-[var(--sa-primary-foreground)] hover:opacity-90 border-transparent shadow-xs',
        secondary:
            'bg-[var(--sa-secondary)] text-[var(--sa-secondary-foreground)] hover:bg-[var(--sa-accent)] border-transparent',
        outline:
            'border-[var(--sa-border)] bg-[var(--sa-background)] text-[var(--sa-foreground)] hover:bg-[var(--sa-accent)] hover:text-[var(--sa-accent-foreground)] shadow-2xs',
        ghost: 'border-transparent bg-transparent text-[var(--sa-foreground)] hover:bg-[var(--sa-accent)] hover:text-[var(--sa-accent-foreground)]',
        destructive:
            'bg-[var(--sa-destructive)] text-[var(--sa-destructive-foreground)] hover:opacity-90 border-transparent shadow-xs',
    }
    const sizeStyles: Record<ButtonSize, string> = {
        default: 'h-9 px-4 py-2 text-sm',
        sm: 'h-8 rounded-md px-3 text-xs',
        xs: 'h-7 rounded-md px-2.5 text-xs',
        icon: 'h-9 w-9 p-0',
    }
    return (
        <button
            ref={ref}
            type={type}
            className={cn(
                'inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-lg border font-medium whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--sa-ring)] focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--sa-background)] disabled:pointer-events-none disabled:opacity-50',
                variantStyles[variant],
                sizeStyles[size],
                className,
            )}
            {...props}
        />
    )
})

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(
    function Input({ className, ...props }, ref) {
        return (
            <input
                ref={ref}
                className={cn(
                    'flex h-9 w-full min-w-0 rounded-lg border border-[var(--sa-input)] bg-[var(--sa-background)] px-3 py-1 text-base text-[var(--sa-foreground)] shadow-2xs transition-colors placeholder:text-[var(--sa-muted-foreground)] focus-visible:border-[var(--sa-ring)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--sa-ring)]/30 disabled:cursor-not-allowed disabled:opacity-50 sm:text-sm',
                    className,
                )}
                {...props}
            />
        )
    },
)

export const Textarea = forwardRef<
    HTMLTextAreaElement,
    TextareaHTMLAttributes<HTMLTextAreaElement>
>(function Textarea({ className, ...props }, ref) {
    return (
        <textarea
            ref={ref}
            className={cn(
                'flex min-h-20 w-full min-w-0 rounded-lg border border-[var(--sa-input)] bg-[var(--sa-background)] px-3 py-2 text-base text-[var(--sa-foreground)] shadow-2xs transition-colors placeholder:text-[var(--sa-muted-foreground)] focus-visible:border-[var(--sa-ring)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--sa-ring)]/30 disabled:cursor-not-allowed disabled:opacity-50 sm:text-sm',
                className,
            )}
            {...props}
        />
    )
})

export const NativeSelect = forwardRef<
    HTMLSelectElement,
    SelectHTMLAttributes<HTMLSelectElement> & { wrapperClassName?: string }
>(function NativeSelect({ className, wrapperClassName, children, ...props }, ref) {
    return (
        <div className={cn('relative w-full min-w-0', wrapperClassName)}>
            <select
                ref={ref}
                className={cn(
                    'block h-9 w-full min-w-0 appearance-none rounded-lg border border-[var(--sa-input)] bg-[var(--sa-background)] py-1 pr-8 pl-3 text-base text-[var(--sa-foreground)] shadow-2xs transition-colors focus-visible:border-[var(--sa-ring)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--sa-ring)]/30 disabled:cursor-not-allowed disabled:opacity-50 sm:text-sm',
                    className,
                )}
                {...props}
            >
                {children}
            </select>
            <ChevronDown
                className="pointer-events-none absolute top-1/2 right-2.5 h-4 w-4 -translate-y-1/2 text-[var(--sa-muted-foreground)]"
                aria-hidden="true"
            />
        </div>
    )
})

export const Checkbox = forwardRef<
    HTMLInputElement,
    Omit<InputHTMLAttributes<HTMLInputElement>, 'type'>
>(function Checkbox({ className, ...props }, ref) {
    return (
        <input
            ref={ref}
            type="checkbox"
            className={cn(
                'h-4 w-4 shrink-0 cursor-pointer rounded border border-[var(--sa-input)] accent-[var(--sa-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--sa-ring)] focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--sa-background)] disabled:cursor-not-allowed disabled:opacity-50',
                className,
            )}
            {...props}
        />
    )
})

export function Table({ className, ...props }: TableHTMLAttributes<HTMLTableElement>) {
    return (
        <div className="w-full overflow-x-auto">
            <table className={cn('w-full caption-bottom text-sm', className)} {...props} />
        </div>
    )
}

export function TableHeader({ className, ...props }: HTMLAttributes<HTMLTableSectionElement>) {
    return (
        <thead
            className={cn(
                'border-b border-[var(--sa-border)] bg-[var(--sa-muted)]/50 [&_tr]:border-b',
                className,
            )}
            {...props}
        />
    )
}

export function TableBody({ className, ...props }: HTMLAttributes<HTMLTableSectionElement>) {
    return <tbody className={cn('[&_tr:last-child]:border-0', className)} {...props} />
}

export function TableRow({ className, ...props }: HTMLAttributes<HTMLTableRowElement>) {
    return (
        <tr
            className={cn(
                'border-b border-[var(--sa-border)] transition-colors hover:bg-[var(--sa-muted)]/40',
                className,
            )}
            {...props}
        />
    )
}

export function TableHead({ className, ...props }: ThHTMLAttributes<HTMLTableCellElement>) {
    return (
        <th
            className={cn(
                'h-10 px-3 text-left align-middle text-xs font-medium text-[var(--sa-muted-foreground)]',
                className,
            )}
            {...props}
        />
    )
}

export function TableCell({ className, ...props }: TdHTMLAttributes<HTMLTableCellElement>) {
    return <td className={cn('p-3 align-middle text-sm', className)} {...props} />
}

type AlertVariant = 'default' | 'destructive' | 'warning'

export function Alert({
    className,
    variant = 'default',
    ...props
}: HTMLAttributes<HTMLDivElement> & { variant?: AlertVariant }) {
    const styles: Record<AlertVariant, string> = {
        default: 'border-[var(--sa-border)] bg-[var(--sa-muted)]/50 text-[var(--sa-foreground)]',
        destructive:
            'border-[var(--sa-destructive-border)] bg-[var(--sa-destructive-soft)] text-[var(--sa-destructive-text)]',
        warning:
            'border-[var(--sa-warning-border)] bg-[var(--sa-warning-soft)] text-[var(--sa-warning-text)]',
    }
    return (
        <div
            className={cn(
                'rounded-lg border px-3.5 py-2.5 text-sm leading-relaxed',
                styles[variant],
                className,
            )}
            {...props}
        />
    )
}

export function Kbd({ className, ...props }: HTMLAttributes<HTMLElement>) {
    return (
        <kbd
            className={cn(
                'pointer-events-none inline-flex h-5 min-w-5 items-center justify-center rounded border border-current/20 bg-current/5 px-1 font-mono text-[10px] font-medium opacity-80',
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
