import { ChevronLeft, ChevronRight } from 'lucide-react'
import { ShadcnButton } from './shadcn/primitives'
import { useAdminUi } from './ui'

export function Pagination({
    page,
    total,
    busy,
    change,
}: {
    page: number
    total: number
    busy: boolean
    change: (page: number) => void
}) {
    const ui = useAdminUi()
    return (
        <nav
            className="flex flex-wrap items-center justify-center gap-2"
            aria-label={ui.message('Pages')}
        >
            <ShadcnButton
                variant="outline"
                size="sm"
                disabled={busy || page === 0}
                onClick={() => change(page - 1)}
            >
                <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{ui.message('Previous')}</span>
            </ShadcnButton>
            <span className="min-w-14 text-center text-xs font-medium text-[var(--sa-muted-foreground)] tabular-nums">
                {page + 1} / {total}
            </span>
            <ShadcnButton
                variant="outline"
                size="sm"
                disabled={busy || page + 1 >= total}
                onClick={() => change(page + 1)}
            >
                <span>{ui.message('Next')}</span>
                <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
            </ShadcnButton>
        </nav>
    )
}
