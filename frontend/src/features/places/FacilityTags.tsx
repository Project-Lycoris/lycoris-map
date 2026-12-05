import type { Marker } from '@/shared/api/markers'
import { useUi } from '@/shared/i18n/ui'
import { categoryLabels } from './model'

export function FacilityTags({ place }: { place: Pick<Marker, 'category' | 'categories'> }) {
    const ui = useUi()
    const values = place.categories?.length ? place.categories : [place.category]
    if (!values.length) return null
    return (
        <>
            {values.map((value) => (
                <span key={value} className={`place-tag facility-${value}`}>
                    {ui.message(categoryLabels[value])}
                </span>
            ))}
        </>
    )
}
