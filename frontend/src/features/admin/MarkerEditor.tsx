import { useState } from 'react'
import { venueLabels } from '@/features/places/venue'
import type { Marker, VenueType } from '@/shared/api/markers'
import { markerTextSchema, type MarkerText } from '@/shared/api/markerWrites'
import { categoryLabels } from '@/features/places/model'
import { cn } from '@/shared/lib/cn'
import {
    Alert,
    Card,
    CardContent,
    CardHeader,
    CardTitle,
    Checkbox,
    Input,
    NativeSelect,
    ShadcnButton,
    Textarea,
} from './shadcn/primitives'
import { useAdminUi } from './ui'
import { useAdminWork } from './work'
import { editMarker } from './api'

export function draftFromMarker(marker: Marker): MarkerText {
    return {
        title: marker.title,
        category: marker.category,
        categories: marker.categories ?? [marker.category],
        openingHoursNote: marker.openingHoursNote ?? '',
        venueType: (marker.categories ?? [marker.category]).includes('accessible_toilet')
            ? (marker.venueType ?? null)
            : null,
        description: marker.description ?? '',
        isPublic: marker.isPublic,
        openTimeStart: marker.openTimeStart ?? '',
        openTimeEnd: marker.openTimeEnd ?? '',
        language: marker.contentLanguage === 'en' ? 'en' : 'zh',
    }
}

/**
 * The shared marker form fields, also used by "approve with changes".
 * Keeping one implementation means the moderation form and the review form
 * validate and submit exactly the same `MarkerText` shape.
 */
export function MarkerFields({
    draft,
    setDraft,
    disabled,
}: {
    draft: MarkerText
    setDraft: (value: MarkerText) => void
    disabled: boolean
}) {
    const ui = useAdminUi()
    return (
        <fieldset disabled={disabled} className="space-y-4 border-0 p-0">
            <label className="grid gap-1.5 text-xs font-medium text-[var(--sa-foreground)]">
                <span>{ui.message('Title')}</span>
                <Input
                    required
                    maxLength={120}
                    value={draft.title}
                    onChange={(e) => setDraft({ ...draft, title: e.target.value })}
                />
            </label>
            <fieldset className="space-y-2 border-0 p-0">
                <legend className="text-xs font-medium text-[var(--sa-foreground)]">
                    {ui.message('Category')}
                </legend>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {Object.entries(categoryLabels).map(([value, label]) => {
                        const category = value as MarkerText['category'],
                            selected = draft.categories ?? [draft.category],
                            isChecked = selected.includes(category)
                        return (
                            <label
                                key={value}
                                className={cn(
                                    'flex cursor-pointer items-center justify-between gap-2 rounded-lg border px-3 py-2 text-sm transition-colors',
                                    isChecked
                                        ? 'border-[var(--sa-primary)]/40 bg-[var(--sa-accent)]/70'
                                        : 'border-[var(--sa-border)] bg-[var(--sa-background)] hover:bg-[var(--sa-muted)]/50',
                                )}
                            >
                                <span className="flex items-center gap-2">
                                    <Checkbox
                                        checked={isChecked}
                                        onChange={() => {
                                            const next = isChecked
                                                ? selected.filter((v) => v !== category)
                                                : [...selected, category]
                                            setDraft({
                                                ...draft,
                                                category: next[0] ?? draft.category,
                                                categories: next,
                                                venueType: next.includes('accessible_toilet')
                                                    ? (draft.venueType ?? 'other')
                                                    : null,
                                            })
                                        }}
                                    />
                                    <span>{ui.message(label)}</span>
                                </span>
                                {isChecked && selected.length > 1 && (
                                    <ShadcnButton
                                        variant={selected[0] === category ? 'secondary' : 'outline'}
                                        size="xs"
                                        disabled={selected[0] === category}
                                        onClick={() =>
                                            setDraft({
                                                ...draft,
                                                category,
                                                categories: [
                                                    category,
                                                    ...selected.filter((v) => v !== category),
                                                ],
                                            })
                                        }
                                    >
                                        {ui.message(
                                            selected[0] === category
                                                ? 'Primary type'
                                                : 'Make primary',
                                        )}
                                    </ShadcnButton>
                                )}
                            </label>
                        )
                    })}
                </div>
            </fieldset>
            {(draft.categories ?? [draft.category]).includes('accessible_toilet') && (
                <label className="grid gap-1.5 text-xs font-medium text-[var(--sa-foreground)]">
                    <span>{ui.message('Venue type')}</span>
                    <NativeSelect
                        value={draft.venueType ?? ''}
                        onChange={(e) =>
                            setDraft({ ...draft, venueType: e.target.value as VenueType })
                        }
                    >
                        <option value="" disabled>
                            {ui.message('Choose a venue type')}
                        </option>
                        {Object.entries(venueLabels).map(([value, label]) => (
                            <option value={value} key={value}>
                                {ui.message(label)}
                            </option>
                        ))}
                    </NativeSelect>
                </label>
            )}
            <label className="grid gap-1.5 text-xs font-medium text-[var(--sa-foreground)]">
                <span>{ui.message('Description')}</span>
                <Textarea
                    rows={4}
                    value={draft.description}
                    onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                />
            </label>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="grid gap-1.5 text-xs font-medium text-[var(--sa-foreground)]">
                    <span>{ui.message('Opening Time')}</span>
                    <Input
                        type="time"
                        value={draft.openTimeStart}
                        onChange={(e) => setDraft({ ...draft, openTimeStart: e.target.value })}
                    />
                </label>
                <label className="grid gap-1.5 text-xs font-medium text-[var(--sa-foreground)]">
                    <span>{ui.message('Closing Time')}</span>
                    <Input
                        type="time"
                        value={draft.openTimeEnd}
                        onChange={(e) => setDraft({ ...draft, openTimeEnd: e.target.value })}
                    />
                </label>
            </div>
            <label className="grid gap-1.5 text-xs font-medium text-[var(--sa-foreground)]">
                <span>{ui.message('Opening hours note')}</span>
                <Textarea
                    rows={3}
                    maxLength={1000}
                    value={draft.openingHoursNote ?? ''}
                    onChange={(e) => setDraft({ ...draft, openingHoursNote: e.target.value })}
                />
            </label>
        </fieldset>
    )
}

export function MarkerEditor({ marker, close }: { marker: Marker; close: () => void }) {
    const ui = useAdminUi(),
        work = useAdminWork(),
        [error, setError] = useState('')
    const [baseVersion] = useState<number>(() => marker.version)
    const [draft, setDraft] = useState<MarkerText>(() => draftFromMarker(marker))
    return (
        <section>
            <Card>
                <CardHeader>
                    <CardTitle className="text-base">
                        {ui.message('Edit place content')} · #{marker.id}
                    </CardTitle>
                </CardHeader>
                <CardContent>
                    <form
                        className="space-y-4"
                        onSubmit={(event) => {
                            event.preventDefault()
                            const result = markerTextSchema.safeParse(draft)
                            if (!result.success) {
                                setError('Check the title and both opening times.')
                                return
                            }
                            setError('')
                            work.confirm({
                                label: `${ui.message('Edit place content')} · ${draft.title}`,
                                detail: ui.message(
                                    'This saves changes while keeping the current review status.',
                                ),
                                action: async (signal) => {
                                    await editMarker(marker.id, result.data, signal, {
                                        expectedVersion: baseVersion,
                                    })
                                    close()
                                },
                            })
                        }}
                    >
                        <MarkerFields draft={draft} setDraft={setDraft} disabled={work.busy} />
                        <div className="flex flex-wrap items-center gap-2 pt-1">
                            <ShadcnButton type="submit">{ui.message('Save')}</ShadcnButton>
                            <ShadcnButton variant="outline" onClick={close}>
                                {ui.message('Cancel')}
                            </ShadcnButton>
                        </div>
                        {error && (
                            <Alert variant="destructive" role="alert">
                                {ui.message(error)}
                            </Alert>
                        )}
                    </form>
                </CardContent>
            </Card>
        </section>
    )
}
