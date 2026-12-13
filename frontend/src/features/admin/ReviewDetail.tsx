import { useEffect, useRef, useState } from 'react'
import { useQuery, type UseQueryResult } from '@tanstack/react-query'
import { Check, ClipboardCheck, ExternalLink, Pencil, X } from 'lucide-react'
import { ApiError } from '@/shared/api/ApiError'
import { markerTextSchema, type MarkerText } from '@/shared/api/markerWrites'
import { readAccountPlace } from '@/shared/api/privatePlaces'
import type { Marker } from '@/shared/api/markers'
import { FacilityTags } from '@/features/places/FacilityTags'
import { VenueTag } from '@/features/places/VenueTag'
import { categoryLabels, openingHours, publicImageUrl } from '@/features/places/model'
import { AdminPhoto } from './AdminPhoto'
import { cn } from '@/shared/lib/cn'
import {
    Alert,
    Badge,
    Card,
    CardContent,
    CardFooter,
    CardHeader,
    Kbd,
    NativeSelect,
    ShadcnButton,
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
    Textarea,
} from './shadcn/primitives'
import { useAdminUi } from './ui'
import { useAdminWork } from './work'
import { draftFromMarker, MarkerFields } from './MarkerEditor'
import { PlaceMapPreview } from './PlaceMapPreview'
import { ModerationTimeline } from './ModerationTimeline'
import { fullTime, relativeTime } from './time'
import { comparisonRows } from './comparison'
import { moderationError } from './undoQueue'
import {
    isEditProposalPermanentlyStale,
    isEditProposalStale,
    itemMarkerId,
    proposalDraft,
    type ReviewItem,
} from './reviewModel'
import { QUICK_REASONS } from './reason'

const quickReasons = [
    'Information is inaccurate',
    'Duplicate place',
    'Wrong location',
    'Inappropriate photo',
    'Unrelated to accessibility or friendly facilities',
]

export function ReviewDetail({
    item,
    onApprove,
    onReject,
    onApproveWithChanges,
    onOverlayChange,
    rejectRequest = 0,
    editRequest = 0,
    verifying = false,
    versionConflicted = false,
    conflictedMarkerVersion,
}: {
    item: ReviewItem | null
    onApprove: (item: ReviewItem) => void
    onReject: (item: ReviewItem, reason: string, expectedVersion?: number) => void
    onApproveWithChanges: (
        item: ReviewItem,
        changes: MarkerText,
        expectedVersion?: number,
    ) => Promise<void>
    onOverlayChange?: (open: boolean) => void
    rejectRequest?: number
    editRequest?: number
    verifying?: boolean
    versionConflicted?: boolean
    conflictedMarkerVersion?: number | undefined
}) {
    const ui = useAdminUi()
    if (!item)
        return (
            <aside aria-label={ui.message('Review details')}>
                <Card className="flex min-h-72 flex-col items-center justify-center gap-2.5 p-8 text-center">
                    <span className="flex h-11 w-11 items-center justify-center rounded-full bg-[var(--sa-muted)] text-[var(--sa-muted-foreground)]">
                        <ClipboardCheck className="h-5 w-5" aria-hidden="true" />
                    </span>
                    <p className="text-sm text-[var(--sa-muted-foreground)]">
                        {ui.message('Select an item from the list to view details.')}
                    </p>
                </Card>
            </aside>
        )
    return (
        <DetailBody
            key={item.key}
            item={item}
            onApprove={onApprove}
            onReject={onReject}
            onApproveWithChanges={onApproveWithChanges}
            onOverlayChange={onOverlayChange}
            rejectRequest={rejectRequest}
            editRequest={editRequest}
            verifying={verifying}
            versionConflicted={versionConflicted}
            conflictedMarkerVersion={conflictedMarkerVersion}
        />
    )
}

function DetailBody({
    item,
    onApprove,
    onReject,
    onApproveWithChanges,
    onOverlayChange,
    rejectRequest,
    editRequest,
    verifying,
    versionConflicted,
    conflictedMarkerVersion,
}: {
    item: ReviewItem
    onApprove: (item: ReviewItem) => void
    onReject: (item: ReviewItem, reason: string, expectedVersion?: number) => void
    onApproveWithChanges: (
        item: ReviewItem,
        changes: MarkerText,
        expectedVersion?: number,
    ) => Promise<void>
    onOverlayChange: ((open: boolean) => void) | undefined
    rejectRequest: number
    editRequest: number
    verifying: boolean
    versionConflicted: boolean
    conflictedMarkerVersion: number | undefined
}) {
    const ui = useAdminUi(),
        work = useAdminWork()
    const current = useQuery({
        queryKey: [...work.prefix, 'current', item.kind === 'edit' ? item.markerId : null, 'zh'],
        enabled: item.kind === 'edit',
        gcTime: 0,
        retry: false,
        queryFn: ({ signal }) =>
            work.run(
                (s) => readAccountPlace(String(item.kind === 'edit' ? item.markerId : 0), 'zh', s),
                signal,
            ),
    })
    const stale =
        item.kind === 'edit' &&
        (isEditProposalPermanentlyStale(item.edit) ||
            (!verifying &&
                !current.isPending &&
                !current.isError &&
                isEditProposalStale(item.edit, current.data)))
    const title = item.kind === 'edit' ? (current.data?.title ?? item.title) : item.title
    const approveDisabled =
        versionConflicted ||
        (item.kind === 'edit' && (verifying || stale || current.isPending || current.isError))
    const [rejecting, setRejecting] = useState(false)
    const [editing, setEditing] = useState(false)
    const rejectTrigger = useRef<HTMLButtonElement>(null)
    const consumedReject = useRef(rejectRequest)
    const consumedEdit = useRef(editRequest)
    useEffect(() => {
        if (rejectRequest !== consumedReject.current) {
            setEditing(false)
            setRejecting(true)
        }
        consumedReject.current = rejectRequest
    }, [rejectRequest])
    useEffect(() => {
        if (editRequest !== consumedEdit.current && item.kind !== 'image') {
            setRejecting(false)
            setEditing(true)
        }
        consumedEdit.current = editRequest
    }, [editRequest, item.kind])
    useEffect(() => {
        onOverlayChange?.(rejecting || editing)
        return () => onOverlayChange?.(false)
    }, [rejecting, editing, onOverlayChange])
    const closeReject = () => {
        setRejecting(false)
        requestAnimationFrame(() => rejectTrigger.current?.focus())
    }
    return (
        <aside className="review-detail" aria-label={ui.message('Review details')}>
            <Card className="overflow-clip">
                <CardHeader className="space-y-2 border-b border-[var(--sa-border)] pb-4">
                    <div className="flex flex-wrap items-center gap-2">
                        <Badge variant="secondary">{ui.message(kindLabelFor(item))}</Badge>
                    </div>
                    <h2 className="text-lg font-semibold leading-snug tracking-tight break-words sm:text-xl">
                        {title}
                    </h2>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--sa-muted-foreground)]">
                        <span className="font-mono">
                            #{item.kind === 'marker' ? item.id : item.markerId}
                        </span>
                        <span>·</span>
                        <span>
                            {ui.message('Submitted by')} {item.submitter}
                        </span>
                        <span>·</span>
                        <time
                            dateTime={item.createdAt}
                            title={fullTime(item.createdAt, ui.language)}
                        >
                            {relativeTime(item.createdAt, ui.language)}
                        </time>
                        <span className="hidden sm:inline">
                            · {fullTime(item.createdAt, ui.language)}
                        </span>
                    </div>
                </CardHeader>
                <CardContent className="space-y-5 pt-5">
                    {stale && (
                        <Alert variant="warning" role="alert">
                            {ui.message(
                                'This place changed after the proposal was submitted. The proposal is out of date and can only be rejected.',
                            )}
                        </Alert>
                    )}
                    {item.kind === 'marker' && <NewPlaceDetail item={item} />}
                    {item.kind === 'edit' && <EditDetail item={item} current={current} />}
                    {item.kind === 'image' && <ImageDetail item={item} />}
                    <ModerationTimeline markerId={itemMarkerId(item)} />
                </CardContent>
                <CardFooter className="sticky bottom-0 z-10 rounded-b-xl bg-[var(--sa-card)]/95 backdrop-blur-sm">
                    <ShadcnButton
                        variant="default"
                        size="sm"
                        onClick={() => onApprove(item)}
                        disabled={approveDisabled}
                        aria-keyshortcuts="a"
                        aria-label={ui.message('Approve')}
                    >
                        <Check className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{ui.message('Approve')}</span>
                        <Kbd aria-hidden="true" className="hidden sm:inline-flex">
                            A
                        </Kbd>
                    </ShadcnButton>
                    <ShadcnButton
                        ref={rejectTrigger}
                        variant="destructive"
                        size="sm"
                        onClick={() => {
                            setEditing(false)
                            setRejecting(true)
                        }}
                        disabled={versionConflicted}
                        aria-keyshortcuts="r"
                        aria-label={ui.message('Reject')}
                    >
                        <X className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{ui.message('Reject')}</span>
                        <Kbd aria-hidden="true" className="hidden sm:inline-flex">
                            R
                        </Kbd>
                    </ShadcnButton>
                    {item.kind !== 'image' && (
                        <ShadcnButton
                            variant="outline"
                            size="sm"
                            onClick={() => {
                                setRejecting(false)
                                setEditing(true)
                            }}
                            disabled={approveDisabled}
                            aria-keyshortcuts="e"
                            aria-label={ui.message('Modify and approve')}
                        >
                            <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{ui.message('Modify and approve')}</span>
                            <Kbd aria-hidden="true" className="hidden sm:inline-flex">
                                E
                            </Kbd>
                        </ShadcnButton>
                    )}
                </CardFooter>
                {rejecting && (
                    <div className="border-t border-[var(--sa-border)] p-4 sm:p-5">
                        <RejectPanel
                            item={item}
                            stale={stale}
                            conflictedMarkerVersion={conflictedMarkerVersion}
                            close={closeReject}
                            submit={(reason, expectedVersion) => {
                                setRejecting(false)
                                onReject(item, reason, expectedVersion)
                            }}
                        />
                    </div>
                )}
                {editing && (
                    <div className="border-t border-[var(--sa-border)] p-4 sm:p-5">
                        <ApproveWithChanges
                            item={item}
                            disabled={approveDisabled}
                            close={() => setEditing(false)}
                            submit={(changes, expectedVersion) =>
                                onApproveWithChanges(item, changes, expectedVersion)
                            }
                        />
                    </div>
                )}
            </Card>
        </aside>
    )
}

function kindLabelFor(item: ReviewItem): string {
    return item.kind === 'marker'
        ? 'New place'
        : item.kind === 'edit'
          ? 'Content changes'
          : 'Photo submission'
}

function SubmitterStats({ item }: { item: ReviewItem }) {
    const ui = useAdminUi(),
        stats = item.stats
    if (!stats) return null
    return (
        <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--sa-muted-foreground)]">
            <Badge variant="success">
                {ui.message('Approved')} {stats.approved}
            </Badge>
            <Badge variant="destructive">
                {ui.message('Rejected')} {stats.rejected}
            </Badge>
            <Badge variant="warning">
                {ui.message('Pending')} {stats.pending}
            </Badge>
        </div>
    )
}

function NewPlaceDetail({ item }: { item: Extract<ReviewItem, { kind: 'marker' }> }) {
    const ui = useAdminUi(),
        marker = item.marker,
        image = publicImageUrl(marker.markImage)
    return (
        <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
                <FacilityTags place={marker} />
                <VenueTag place={marker} />
                <Badge variant="outline">{ui.message(categoryLabels[marker.category])}</Badge>
                <Badge variant="secondary">
                    {ui.message(marker.isPublic ? 'Public' : 'Private')}
                </Badge>
            </div>
            {marker.description && (
                <p className="rounded-lg bg-[var(--sa-muted)]/50 p-3 text-sm leading-relaxed break-words whitespace-pre-wrap text-[var(--sa-foreground)] [overflow-wrap:anywhere]">
                    {marker.description}
                </p>
            )}
            <dl className="grid grid-cols-1 gap-3 rounded-lg border border-[var(--sa-border)] p-3.5 text-sm sm:grid-cols-2">
                <div>
                    <dt className="text-xs font-medium text-[var(--sa-muted-foreground)]">
                        {ui.message('Opening hours')}
                    </dt>
                    <dd className="mt-0.5 font-medium">{openingHours(marker, ui.language)}</dd>
                </div>
                <div>
                    <dt className="text-xs font-medium text-[var(--sa-muted-foreground)]">
                        {ui.message('Opening hours note')}
                    </dt>
                    <dd className="mt-0.5 break-words">{marker.openingHoursNote || '—'}</dd>
                </div>
                <div className="sm:col-span-2">
                    <dt className="text-xs font-medium text-[var(--sa-muted-foreground)]">
                        {ui.message('Coordinates')}
                    </dt>
                    <dd className="mt-0.5 font-mono text-xs text-[var(--sa-muted-foreground)]">
                        {marker.lat}, {marker.lng}
                    </dd>
                </div>
            </dl>
            <div className="space-y-2">
                <p className="text-xs text-[var(--sa-muted-foreground)]">
                    {ui.message('Submitted by')} {marker.username}
                </p>
                <SubmitterStats item={item} />
            </div>
            <div className="space-y-2">
                <PlaceMapPreview lat={marker.lat} lng={marker.lng} title={marker.title} />
                <a
                    href={`/maps?markerId=${marker.id}`}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex h-8 items-center gap-1.5 rounded-md border border-[var(--sa-border)] bg-[var(--sa-background)] px-3 text-xs font-medium text-[var(--sa-foreground)] no-underline transition-colors hover:bg-[var(--sa-accent)]"
                >
                    <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{ui.message('Open in map')}</span>
                </a>
            </div>
            {image && (
                <a
                    href={image}
                    target="_blank"
                    rel="noreferrer"
                    className="block w-fit overflow-hidden rounded-lg border border-[var(--sa-border)]"
                >
                    <AdminPhoto
                        className="max-h-72 max-w-full object-contain"
                        src={image}
                        variant="detail"
                        alt={ui.message('Photo')}
                    />
                </a>
            )}
        </div>
    )
}

function EditDetail({
    item,
    current,
}: {
    item: Extract<ReviewItem, { kind: 'edit' }>
    current: UseQueryResult<Marker, Error>
}) {
    const ui = useAdminUi(),
        edit = item.edit
    const rows = current.data ? comparisonRows(current.data, edit, ui.message) : []
    const changed = rows.filter((row) => row.changed)
    const unchanged = rows.filter((row) => !row.changed)
    return (
        <div className="space-y-4">
            <h3 className="text-xs font-semibold tracking-wider text-[var(--sa-muted-foreground)] uppercase">
                {ui.message('Current place')}
            </h3>
            {current.isPending && (
                <p role="status" className="text-sm text-[var(--sa-muted-foreground)]">
                    {ui.message('Loading places…')}
                </p>
            )}
            {current.isError && (
                <Alert
                    variant="destructive"
                    role="alert"
                    className="flex items-center justify-between gap-2"
                >
                    <span>{ui.message('This place is unavailable.')}</span>
                    <ShadcnButton
                        variant="outline"
                        size="xs"
                        onClick={() => void current.refetch()}
                    >
                        {ui.message('Retry')}
                    </ShadcnButton>
                </Alert>
            )}
            {current.data && (
                <>
                    <p className="text-sm font-medium">{current.data.title}</p>
                    {current.data.contentLanguage !== edit.language && (
                        <p className="text-xs text-[var(--sa-muted-foreground)]">
                            {ui.message(
                                'Original content shown because this translation is unavailable.',
                            )}
                        </p>
                    )}
                    {changed.length ? (
                        <div className="overflow-hidden rounded-lg border border-[var(--sa-border)]">
                            <Table className="table-fixed">
                                <caption className="sr-only">
                                    {ui.message('Proposed changes')}
                                </caption>
                                <TableHeader>
                                    <TableRow>
                                        <TableHead scope="col" className="w-24 sm:w-32">
                                            {ui.message('Field')}
                                        </TableHead>
                                        <TableHead scope="col">{ui.message('Current')}</TableHead>
                                        <TableHead scope="col">{ui.message('Proposed')}</TableHead>
                                    </TableRow>
                                </TableHeader>
                                <TableBody>
                                    {changed.map((row) => (
                                        <TableRow key={row.key}>
                                            <th
                                                scope="row"
                                                className="bg-[var(--sa-warning-soft)]/60 p-3 text-left align-top text-xs font-medium break-words text-[var(--sa-warning-text)] [overflow-wrap:anywhere]"
                                            >
                                                {ui.message(row.label)}
                                            </th>
                                            <TableCell className="align-top break-words [overflow-wrap:anywhere]">
                                                <span className="text-[var(--sa-destructive-text)] line-through">
                                                    {row.current}
                                                </span>
                                                <span
                                                    aria-hidden="true"
                                                    className="mx-1 text-[var(--sa-muted-foreground)]"
                                                >
                                                    →
                                                </span>
                                                <span className="sr-only">
                                                    {' '}
                                                    {ui.message('changed to')}{' '}
                                                </span>
                                            </TableCell>
                                            <TableCell className="align-top break-words [overflow-wrap:anywhere]">
                                                <span className="inline-block max-w-full rounded bg-[var(--sa-success-soft)] px-1.5 py-0.5 text-[var(--sa-success-text)]">
                                                    {row.proposed}
                                                </span>
                                            </TableCell>
                                        </TableRow>
                                    ))}
                                </TableBody>
                            </Table>
                        </div>
                    ) : (
                        <p className="text-sm text-[var(--sa-muted-foreground)]">
                            {ui.message('No changes in this proposal.')}
                        </p>
                    )}
                    {unchanged.length > 0 && (
                        <details className="rounded-lg border border-[var(--sa-border)]">
                            <summary className="cursor-pointer px-3.5 py-2.5 text-xs font-medium text-[var(--sa-muted-foreground)] hover:text-[var(--sa-foreground)]">
                                {unchanged.length} {ui.message('other fields unchanged')}
                            </summary>
                            <div className="border-t border-[var(--sa-border)]">
                                <Table>
                                    <TableBody>
                                        {unchanged.map((row) => (
                                            <TableRow key={row.key}>
                                                <th
                                                    scope="row"
                                                    className="p-3 text-left text-xs font-medium whitespace-nowrap text-[var(--sa-muted-foreground)]"
                                                >
                                                    {ui.message(row.label)}
                                                </th>
                                                <TableCell className="text-xs break-words">
                                                    {row.current}
                                                </TableCell>
                                                <TableCell className="text-xs break-words">
                                                    {row.proposed}
                                                </TableCell>
                                            </TableRow>
                                        ))}
                                    </TableBody>
                                </Table>
                            </div>
                        </details>
                    )}
                </>
            )}
        </div>
    )
}

function ImageDetail({ item }: { item: Extract<ReviewItem, { kind: 'image' }> }) {
    const ui = useAdminUi(),
        work = useAdminWork(),
        image = publicImageUrl(item.image.imageUrl),
        current = useQuery({
            queryKey: [...work.prefix, 'current', item.markerId, 'zh'],
            gcTime: 0,
            retry: false,
            queryFn: ({ signal }) =>
                work.run((s) => readAccountPlace(String(item.markerId), 'zh', s), signal),
        })
    return (
        <div className="space-y-4">
            {image ? (
                <a
                    href={image}
                    target="_blank"
                    rel="noreferrer"
                    className="block w-fit overflow-hidden rounded-lg border border-[var(--sa-border)]"
                >
                    <AdminPhoto
                        className="max-h-80 max-w-full object-contain"
                        src={image}
                        variant="detail"
                        alt={ui.message('Photo')}
                    />
                </a>
            ) : (
                <p className="text-sm text-[var(--sa-muted-foreground)]">
                    {ui.message('Image unavailable.')}
                </p>
            )}
            <p>
                <a
                    href={`/maps?markerId=${item.markerId}`}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 text-sm font-medium text-[var(--sa-foreground)] underline underline-offset-4 hover:opacity-80"
                >
                    <span>{item.title}</span>
                    <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                </a>
            </p>
            <div className="space-y-2">
                <p className="text-xs text-[var(--sa-muted-foreground)]">
                    {ui.message('Submitted by')} {item.submitter}
                </p>
                <SubmitterStats item={item} />
            </div>
            {current.data && current.data.photos?.length ? (
                <div className="space-y-2">
                    <h3 className="text-xs font-semibold tracking-wider text-[var(--sa-muted-foreground)] uppercase">
                        {ui.message('Existing photos')}
                    </h3>
                    <ul className="grid grid-cols-3 gap-2 sm:grid-cols-4">
                        {current.data.photos.map((photo) => {
                            const src = publicImageUrl(photo.url)
                            return src ? (
                                <li key={photo.id}>
                                    <a
                                        href={src}
                                        target="_blank"
                                        rel="noreferrer"
                                        className="block overflow-hidden rounded-lg border border-[var(--sa-border)]"
                                    >
                                        <AdminPhoto
                                            className="aspect-square w-full object-cover"
                                            src={src}
                                            variant="thumb"
                                            alt={ui.message('Photo')}
                                            loading="lazy"
                                        />
                                    </a>
                                </li>
                            ) : null
                        })}
                    </ul>
                </div>
            ) : null}
        </div>
    )
}

const STALE_REASON = QUICK_REASONS[5]

export function RejectPanel({
    item,
    stale = false,
    conflictedMarkerVersion,
    close,
    submit,
}: {
    item: ReviewItem
    stale?: boolean
    conflictedMarkerVersion?: number | undefined
    close: () => void
    submit: (reason: string, expectedVersion?: number) => void
}) {
    const ui = useAdminUi(),
        [baseVersion] = useState<number | undefined>(() =>
            item.kind === 'marker' ? item.marker.version : undefined,
        ),
        [quick, setQuick] = useState(stale ? STALE_REASON : ''),
        [text, setText] = useState(''),
        first = useRef<HTMLButtonElement>(null)
    const baseConflicted =
        baseVersion !== undefined &&
        conflictedMarkerVersion !== undefined &&
        baseVersion <= conflictedMarkerVersion
    useEffect(() => {
        if (baseConflicted) close()
    }, [baseConflicted, close])
    useEffect(() => {
        first.current?.focus()
    }, [])
    useEffect(() => {
        const escape = (event: KeyboardEvent) => {
            if (event.key === 'Escape' && !event.isComposing && event.keyCode !== 229) {
                event.preventDefault()
                close()
            }
        }
        window.addEventListener('keydown', escape)
        return () => window.removeEventListener('keydown', escape)
    }, [close])
    useEffect(() => {
        if (!stale) setQuick((value) => (value === STALE_REASON ? '' : value))
    }, [stale])
    const reasons = [
        ...(stale ? [STALE_REASON] : []),
        ...quickReasons.filter((value) => value !== 'Inappropriate photo' || item.kind === 'image'),
    ]
    const activeQuick = !stale && quick === STALE_REASON ? '' : quick
    const reason = [activeQuick, text.trim()].filter(Boolean).join(' · ')
    const reasonLength = Array.from(reason).length
    return (
        <section
            className="space-y-3 rounded-lg border border-[var(--sa-border)] bg-[var(--sa-muted)]/40 p-4"
            aria-label={ui.message('Reject reason')}
            onKeyDown={(event) => {
                if (
                    event.key === 'Enter' &&
                    !event.shiftKey &&
                    !event.nativeEvent.isComposing &&
                    event.nativeEvent.keyCode !== 229 &&
                    event.target instanceof HTMLTextAreaElement
                ) {
                    event.preventDefault()
                    if (reasonLength <= 500 && !baseConflicted) submit(reason, baseVersion)
                }
            }}
        >
            <h3 className="text-sm font-semibold">{ui.message('Reject reason')}</h3>
            <div className="flex flex-wrap gap-1.5">
                {reasons.map((value, index) => (
                    <ShadcnButton
                        key={value}
                        ref={index === 0 ? first : undefined}
                        variant={activeQuick === value ? 'default' : 'outline'}
                        size="xs"
                        aria-pressed={activeQuick === value}
                        onClick={() => setQuick(activeQuick === value ? '' : value)}
                    >
                        {ui.message(value)}
                    </ShadcnButton>
                ))}
            </div>
            <label className="grid gap-1.5 text-xs font-medium text-[var(--sa-foreground)]">
                <span>{ui.message('Reason (optional)')}</span>
                <Textarea
                    rows={3}
                    maxLength={500}
                    value={text}
                    onChange={(event) => setText(event.target.value)}
                />
            </label>
            <p className="text-xs text-[var(--sa-muted-foreground)]">
                {ui.message('Enter confirms; Shift+Enter adds a line.')} {reasonLength}/500
            </p>
            <div className="flex flex-wrap items-center gap-2">
                <ShadcnButton
                    variant="destructive"
                    size="sm"
                    disabled={reasonLength > 500 || baseConflicted}
                    onClick={() => submit(reason, baseVersion)}
                >
                    {ui.message('Confirm reject')}
                </ShadcnButton>
                <ShadcnButton variant="outline" size="sm" onClick={close}>
                    {ui.message('Cancel')}
                </ShadcnButton>
            </div>
        </section>
    )
}

function ApproveWithChanges({
    item,
    disabled = false,
    close,
    submit,
}: {
    item: ReviewItem
    disabled?: boolean
    close: () => void
    submit: (changes: MarkerText, expectedVersion?: number) => Promise<void>
}) {
    const ui = useAdminUi(),
        [baseVersion, setBaseVersion] = useState<number | undefined>(() =>
            item.kind === 'marker' ? item.marker.version : undefined,
        ),
        [draft, setDraft] = useState<MarkerText | null>(() => {
            if (item.kind === 'marker') return draftFromMarker(item.marker)
            return proposalDraft(item)
        }),
        [error, setError] = useState(''),
        [conflictedVersion, setConflictedVersion] = useState<number | null>(null),
        [conflictedEdit, setConflictedEdit] = useState(false),
        [sending, setSending] = useState(false)
    if (!draft) return null
    const hasConflict = conflictedVersion !== null || conflictedEdit
    const canReloadLatest =
        item.kind === 'marker' &&
        conflictedVersion !== null &&
        item.marker.version > conflictedVersion &&
        !disabled
    const reloadLatest = () => {
        if (!canReloadLatest || item.kind !== 'marker') return
        setBaseVersion(item.marker.version)
        setDraft(draftFromMarker(item.marker))
        setConflictedVersion(null)
        setError('')
    }
    return (
        <section
            className="space-y-4 rounded-lg border border-[var(--sa-border)] bg-[var(--sa-muted)]/40 p-4"
            aria-label={ui.message('Modify and approve')}
        >
            <h3 className="text-sm font-semibold">{ui.message('Modify and approve')}</h3>
            <form
                className="space-y-4"
                onSubmit={(event) => {
                    event.preventDefault()
                    if (disabled || sending || hasConflict) return
                    const result = markerTextSchema.safeParse(draft)
                    if (!result.success) {
                        setError('Check the title and both opening times.')
                        return
                    }
                    setError('')
                    setSending(true)
                    submit(result.data, baseVersion)
                        .catch((reason: unknown) => {
                            if (reason instanceof ApiError && reason.status === 409) {
                                if (item.kind === 'marker')
                                    setConflictedVersion(baseVersion ?? item.marker.version)
                                else setConflictedEdit(true)
                            }
                            setError(moderationError(reason))
                        })
                        .finally(() => setSending(false))
                }}
            >
                <MarkerFields draft={draft} setDraft={setDraft} disabled={sending} />
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <label className="grid gap-1.5 text-xs font-medium text-[var(--sa-foreground)]">
                        <span>{ui.message('Visibility')}</span>
                        <NativeSelect
                            value={draft.isPublic ? 'public' : 'private'}
                            onChange={(event) =>
                                setDraft({ ...draft, isPublic: event.target.value === 'public' })
                            }
                        >
                            <option value="public">{ui.message('Public')}</option>
                            <option value="private">{ui.message('Private')}</option>
                        </NativeSelect>
                    </label>
                    <label className="grid gap-1.5 text-xs font-medium text-[var(--sa-foreground)]">
                        <span>{ui.message('Language')}</span>
                        <NativeSelect
                            value={draft.language}
                            onChange={(event) =>
                                setDraft({
                                    ...draft,
                                    language: event.target.value === 'en' ? 'en' : 'zh',
                                })
                            }
                        >
                            <option value="zh">中文</option>
                            <option value="en">English</option>
                        </NativeSelect>
                    </label>
                </div>
                <div className={cn('flex flex-wrap items-center gap-2 pt-1')}>
                    <ShadcnButton
                        type="submit"
                        size="sm"
                        disabled={sending || disabled || hasConflict}
                    >
                        {ui.message('Approve with changes')}
                    </ShadcnButton>
                    {canReloadLatest && (
                        <ShadcnButton variant="outline" size="sm" onClick={reloadLatest}>
                            {ui.message('Load latest changes')}
                        </ShadcnButton>
                    )}
                    <ShadcnButton variant="outline" size="sm" onClick={close}>
                        {ui.message('Cancel')}
                    </ShadcnButton>
                </div>
                {error && (
                    <Alert variant="destructive" role="alert">
                        {ui.message(error)}
                    </Alert>
                )}
            </form>
        </section>
    )
}
