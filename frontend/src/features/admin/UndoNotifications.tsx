import { useEffect, useState } from 'react'
import { RotateCcw, X } from 'lucide-react'
import { Badge, ShadcnButton } from './shadcn/primitives'
import { useAdminUi } from './ui'
import type { QueueEntry } from './undoQueue'

export function UndoNotifications({
    entries,
    undo,
    dismiss,
}: {
    entries: QueueEntry[]
    undo: (id: string) => boolean
    dismiss: (id: string) => void
}) {
    const ui = useAdminUi()
    const [, tick] = useState(0)
    useEffect(() => {
        if (!entries.some((entry) => entry.status === 'pending')) return
        const timer = window.setInterval(() => tick((value) => value + 1), 250)
        return () => window.clearInterval(timer)
    }, [entries])
    const pending = entries.filter((entry) => entry.status === 'pending')
    const shown = pending.slice(-3)
    const extra = pending.length - shown.length
    const results = entries.filter((entry) => entry.status === 'failed' || entry.status === 'done')
    if (!pending.length && !results.length) return null
    return (
        <div className="fixed right-3 bottom-[calc(0.75rem+env(safe-area-inset-bottom,0px))] z-40 flex w-[calc(100%-1.5rem)] max-w-md flex-col gap-2 sm:right-5 sm:bottom-5">
            {shown.map((entry) => (
                <div
                    key={entry.id}
                    className="flex flex-wrap items-center gap-2 rounded-xl border border-[var(--sa-border)] bg-[var(--sa-popover)] px-3.5 py-2.5 text-sm text-[var(--sa-popover-foreground)] shadow-lg"
                    role="status"
                    aria-live="polite"
                >
                    <span className="min-w-0 flex-1 truncate">
                        {ui.message(entry.decision === 'approve' ? 'Approved' : 'Rejected')} ·{' '}
                        {entry.items.length > 1
                            ? `${entry.items.length} ${ui.message('items')}`
                            : `《${entry.items[0]?.title}》`}
                    </span>
                    <Badge variant="outline" className="tabular-nums">
                        {Math.max(0, Math.ceil((entry.deadline - Date.now()) / 1000))}s
                    </Badge>
                    <ShadcnButton variant="default" size="xs" onClick={() => undo(entry.id)}>
                        <RotateCcw className="h-3 w-3" aria-hidden="true" />
                        <span>{ui.message('Undo')}</span>
                    </ShadcnButton>
                </div>
            ))}
            {extra > 0 && (
                <div
                    className="rounded-xl border border-[var(--sa-border)] bg-[var(--sa-popover)] px-3.5 py-2 text-xs text-[var(--sa-muted-foreground)] shadow-md"
                    role="status"
                    aria-live="polite"
                >
                    {extra} {ui.message('more items pending submission')}
                </div>
            )}
            {results.map((entry) =>
                entry.status === 'failed' ? (
                    <div
                        key={entry.id}
                        className="flex flex-wrap items-center gap-2 rounded-xl border border-[var(--sa-destructive-border)] bg-[var(--sa-destructive-soft)] px-3.5 py-2.5 text-sm text-[var(--sa-destructive-text)] shadow-lg"
                        role="alert"
                    >
                        <span className="min-w-0 flex-1 break-words">
                            {entry.items.length > 1
                                ? `${entry.items.length} ${ui.message('items')}`
                                : `《${entry.items[0]?.title}》`}
                            :{' '}
                            {ui.message(
                                entry.error ?? 'The request failed. Refresh and try again.',
                            )}
                        </span>
                        <ShadcnButton variant="outline" size="xs" onClick={() => dismiss(entry.id)}>
                            <X className="h-3 w-3" aria-hidden="true" />
                            <span>{ui.message('Dismiss')}</span>
                        </ShadcnButton>
                    </div>
                ) : (
                    entry.summary && (
                        <div
                            key={entry.id}
                            className={`flex flex-col gap-2 rounded-xl border px-3.5 py-2.5 text-sm shadow-lg ${
                                entry.summary.failed
                                    ? 'border-[var(--sa-destructive-border)] bg-[var(--sa-destructive-soft)] text-[var(--sa-destructive-text)]'
                                    : 'border-[var(--sa-border)] bg-[var(--sa-popover)] text-[var(--sa-popover-foreground)]'
                            }`}
                            role={entry.summary.failed ? 'alert' : 'status'}
                        >
                            <div className="flex flex-wrap items-center gap-2">
                                <span className="min-w-0 flex-1">
                                    {ui.message('Succeeded')} {entry.summary.ok}{' '}
                                    {ui.message('items')}, {ui.message('Failed')}{' '}
                                    {entry.summary.failed} {ui.message('items')}
                                    {entry.summary.skipped > 0 && (
                                        <>
                                            {' · '}
                                            {ui.message('Skipped')} {entry.summary.skipped}{' '}
                                            {ui.message('out-of-date proposals')}
                                        </>
                                    )}
                                    {(entry.summary.skippedUnverified ?? 0) > 0 && (
                                        <>
                                            {' · '}
                                            {ui.message('Skipped')}{' '}
                                            {entry.summary.skippedUnverified}{' '}
                                            {ui.message('unverified proposals (refresh to retry)')}
                                        </>
                                    )}
                                </span>
                                <ShadcnButton
                                    variant="outline"
                                    size="xs"
                                    onClick={() => dismiss(entry.id)}
                                >
                                    <span>{ui.message('Dismiss')}</span>
                                </ShadcnButton>
                            </div>
                            {entry.summary.failures.length > 0 && (
                                <details className="text-xs">
                                    <summary className="cursor-pointer font-medium">
                                        {ui.message('Show failure reasons')}
                                    </summary>
                                    <ul className="mt-1.5 list-disc space-y-1 pl-4">
                                        {entry.summary.failures.map((failure, index) => (
                                            <li key={index}>{ui.message(failure)}</li>
                                        ))}
                                    </ul>
                                </details>
                            )}
                        </div>
                    )
                ),
            )}
        </div>
    )
}
