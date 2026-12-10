import 'leaflet/dist/leaflet.css'
import { AttributionControl, CircleMarker, MapContainer, TileLayer } from 'react-leaflet'
import { osmTileUrl } from '@/features/map/mapSources'
import { useAdminUi } from './ui'

/** Non-interactive location check for a new-place submission. */
export function PlaceMapPreview({ lat, lng, title }: { lat: number; lng: number; title: string }) {
    const ui = useAdminUi()
    return (
        <div
            className="admin-map-preview h-48 w-full overflow-hidden rounded-lg border border-[var(--sa-border)] bg-[var(--sa-muted)] sm:h-52"
            role="img"
            aria-label={`${ui.message('Location preview')}: ${title}`}
        >
            <MapContainer
                center={[lat, lng]}
                zoom={16}
                dragging={false}
                scrollWheelZoom={false}
                doubleClickZoom={false}
                touchZoom={false}
                keyboard={false}
                zoomControl={false}
                attributionControl={false}
                className="h-full w-full"
            >
                <AttributionControl prefix={false} />
                <TileLayer
                    url={osmTileUrl}
                    attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
                />
                <CircleMarker
                    center={[lat, lng]}
                    radius={9}
                    pathOptions={{ color: '#2563eb', fillColor: '#dbeafe', fillOpacity: 1 }}
                />
            </MapContainer>
        </div>
    )
}
