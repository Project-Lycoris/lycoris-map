import { useQuery } from '@tanstack/react-query'
import { History } from 'lucide-react'
import { Alert, Badge, ShadcnButton } from './shadcn/primitives'
import { useAdminUi } from './ui'
import { useAdminWork } from './work'
import * as api from './api'
import { fullTime, relativeTime } from './time'
import { localizedReason } from './reason'

/** Per-place moderation history; tolerates a backend that lacks the route. */
export function ModerationTimeline({ markerId }: { markerId: number }) {
    const ui = useAdminUi(),
        work = useAdminWork(),
        query = useQuery({
            queryKey: [...work.prefix, 'events', markerId],
            gcTime: 0,
            retry: false,
            queryFn: ({ signal }) =>
                work.run(
                    (s) => api.readModerationEvents({ page: 0, size: 20, markerId }, s),
                    signal,
                ),
        })
    if (query.isError && api.isMissingRoute(query.error))
        return (
            <p className="text-xs text-[var(--sa-muted-foreground)]">
                {ui.message('Server update required to view moderation history')}
            </p>
        )
    return (
        <section
            className="space-y-3 border-t border-[var(--sa-border)] pt-4"
            aria-label={ui.message('Moderation history')}
        >
            <h3 className="flex items-center gap-1.5 text-xs font-semibold tracking-wider text-[var(--sa-muted-foreground)] uppercase">
                <History className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{ui.message('Moderation history')}</span>
            </h3>
            {query.isPending && (
                <p role="status" className="text-xs text-[var(--sa-muted-foreground)]">
                    {ui.message('Loading places…')}
                </p>
            )}
            {query.isError && (
                <Alert
                    variant="destructive"
                    role="alert"
                    className="flex items-center justify-between gap-2 text-xs"
                >
                    <span>{ui.message('The request failed. Refresh and try again.')}</span>
                    <ShadcnButton variant="outline" size="xs" onClick={() => void query.refetch()}>
                        {ui.message('Retry')}
                    </ShadcnButton>
                </Alert>
            )}
            {query.data && !query.data.items.length && (
                <p className="text-xs text-[var(--sa-muted-foreground)]">
                    {ui.message('No items.')}
                </p>
            )}
            {query.data && !!query.data.items.length && (
                <ol className="space-y-2.5 border-l-2 border-[var(--sa-border)] pl-3.5">
                    {query.data.items.map((event) => (
                        <li key={event.id} className="space-y-1">
                            <p className="flex flex-wrap items-center gap-1.5 text-xs">
                                <span className="font-medium text-[var(--sa-foreground)]">
                                    {event.actorUsername}
                                </span>
                                <span className="text-[var(--sa-muted-foreground)]">·</span>
                                <Badge variant="secondary" className="text-[11px]">
                                    {ui.message(api.moderationActionLabel(event.action))}
                                </Badge>
                                <span className="text-[var(--sa-muted-foreground)]">·</span>
                                <time
                                    className="text-[var(--sa-muted-foreground)]"
                                    dateTime={event.createdAt}
                                    title={fullTime(event.createdAt, ui.language)}
                                >
                                    {relativeTime(event.createdAt, ui.language)}
                                </time>
                            </p>
                            {event.note && (
                                <p className="text-xs break-words text-[var(--sa-muted-foreground)] [overflow-wrap:anywhere]">
                                    {localizedReason(event.note, ui.message)}
                                </p>
                            )}
                        </li>
                    ))}
                </ol>
            )}
        </section>
    )
}
