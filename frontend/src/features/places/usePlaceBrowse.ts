import { readError } from '@/shared/api/readError'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { Marker } from '@/shared/api/markers'
import { ApiError } from '@/shared/api/ApiError'
import {
    parseMarkerId,
    readNearby,
    readPublicPlace,
    readSearch,
    readViewport,
} from '@/shared/api/markerReads'
import { publicKeys, privateKeys, type Language, type MarkerCategory } from '@/shared/query/keys'
import { useSession } from '@/features/auth/SessionProvider'
import { readAccountPlace } from '@/shared/api/privatePlaces'
import type { LatLng } from '@/features/map/coords'
import type { MapFocus, MapView } from '@/features/map/viewport'
import { viewportWindow, type ViewportWindow } from '@/features/map/viewportWindow'
import {
    evictCachedPublicPlace,
    MAX_CACHED_PUBLIC_MARKERS,
    mergePublicMarkerPool,
    readCachedPublicPlaces,
    writeCachedPublicPlaces,
} from '@/shared/cache/publicPlaceCache'
import { usePreferences } from '@/features/preferences/PreferencesProvider'
import { useLocationFix } from '@/features/map/useLocationFix'
import { distanceMeters } from './model'
import { openingStatus, useOpeningClock } from './openingStatus'

function useDebounced<T>(value: T, delay: number): T {
    const [settled, setSettled] = useState(value)
    useEffect(() => {
        const timer = setTimeout(() => setSettled(value), delay)
        return () => clearTimeout(timer)
    }, [value, delay])
    return settled
}
/** True once `active` has stayed true for `delay`; resets as soon as it clears. */
function useSlowPending(active: boolean, delay = 3000): boolean {
    const [slow, setSlow] = useState(false)
    useEffect(() => {
        if (!active) {
            setSlow(false)
            return
        }
        const timer = setTimeout(() => setSlow(true), delay)
        return () => clearTimeout(timer)
    }, [active, delay])
    return slow
}
const retry = (count: number, error: Error) =>
    count < 1 && (!(error instanceof ApiError) || error.status === 0 || error.status >= 500)
const readOptions = {
    retry,
    staleTime: 30_000,
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
}
const mapReadOptions = {
    retry,
    staleTime: 5 * 60_000,
    gcTime: 30 * 60_000,
    refetchOnWindowFocus: false,
}
const WORLD_BOUNDS = { minLat: -90, maxLat: 90, minLng: -180, maxLng: 180 } as const
export type PlaceBrowseOptions = {
    preloadWorld?: boolean | undefined
}
export type PlaceReadState = {
    pending: boolean
    error: string | null
    retry: () => void
    retryable?: boolean
    loading?: boolean
}

export type PlaceReads = Pick<
    typeof import('@/shared/api/markerReads'),
    'readViewport' | 'readNearby' | 'readSearch' | 'readPublicPlace'
>
const defaultReads: PlaceReads = { readViewport, readNearby, readSearch, readPublicPlace }

export function usePlaceBrowse(
    language: Language,
    rawMarkerId: string | null,
    initialSearch = '',
    reads: PlaceReads = defaultReads,
    options: PlaceBrowseOptions = {},
) {
    const preloadWorld = options.preloadWorld === true
    const { preferences } = usePreferences()
    const client = useQueryClient()
    const session = useSession()
    const scope = reads === defaultReads ? session.scope : null
    const [view, setView] = useState<MapView | null>(null)
    const settledView = useDebounced(view, 150)
    const [viewport, setViewport] = useState<ViewportWindow | null>(null)
    useEffect(() => {
        if (settledView) setViewport((previous) => viewportWindow(previous, settledView))
    }, [settledView])
    const [search, setSearchState] = useState(initialSearch)
    const [nearby, setNearby] = useState<{
        point: LatLng
        category: MarkerCategory
        located: boolean
    } | null>(null)
    const [clusterIds, setClusterIds] = useState<readonly number[] | null>(null)
    const [categoryFilters, setCategoryFilters] = useState<readonly MarkerCategory[]>([])
    const [openNowOnly, setOpenNowOnly] = useState(false)
    const [filterEvent, setFilterEvent] = useState<{
        id: number
        kind: 'filter' | 'clear'
    } | null>(null)
    const clockNow = useOpeningClock(openNowOnly)
    const term = search.trim()
    const query = useDebounced(term, 300)
    const toggleCategoryFilter = useCallback((category: MarkerCategory) => {
        setClusterIds(null)
        setCategoryFilters((current) =>
            current.includes(category)
                ? current.filter((item) => item !== category)
                : [...current, category],
        )
        setFilterEvent((previous) => ({ id: (previous?.id ?? 0) + 1, kind: 'filter' }))
    }, [])
    const toggleOpenNow = useCallback(() => {
        setClusterIds(null)
        setOpenNowOnly((current) => !current)
        setFilterEvent((previous) => ({ id: (previous?.id ?? 0) + 1, kind: 'filter' }))
    }, [])
    const clearFilters = useCallback(() => {
        setCategoryFilters([])
        setOpenNowOnly(false)
        setFilterEvent((previous) => ({ id: (previous?.id ?? 0) + 1, kind: 'clear' }))
    }, [])
    const hasActiveFilters = categoryFilters.length > 0 || openNowOnly
    const [focus, setFocus] = useState<MapFocus | null>(null)
    const focusSequence = useRef(0)
    const focusPoint = useCallback(
        (point: LatLng, zoom = 15) =>
            setFocus({ point, key: `focus-${++focusSequence.current}`, zoom }),
        [],
    )
    const onLocated = useCallback(
        (point: LatLng, automatic: boolean) => {
            // A late initial permission grant must not replace an opened/shared place.
            if (!automatic || (!rawMarkerId && focusSequence.current === 0)) focusPoint(point)
            setNearby((previous) => (previous ? { ...previous, point, located: true } : null))
        },
        [focusPoint, rawMarkerId],
    )
    const location = useLocationFix(onLocated)
    const listPositions = useRef(
        new Map<
            string,
            { offset: number; active: number; sizes?: Map<number, number>; width?: number }
        >(),
    )
    const onView = useCallback(
        (next: MapView) =>
            setView((previous) =>
                JSON.stringify(previous) === JSON.stringify(next) ? previous : next,
            ),
        [],
    )
    const setSearch = (value: string) => {
        setSearchState(value)
        setNearby(null)
        setClusterIds(null)
    }
    const chooseCategory = (category: MarkerCategory) => {
        const point = location.position ?? view?.center
        if (!point) return
        setSearchState('')
        setClusterIds(null)
        setNearby({ point, category, located: location.position !== null })
    }
    const refreshNearbyHere = useCallback(() => {
        if (!nearby || !view?.center) return
        setClusterIds(null)
        setNearby({ point: view.center, category: nearby.category, located: false })
    }, [nearby, view?.center])
    const canSearchNearbyHere = Boolean(
        nearby &&
        view?.center &&
        distanceMeters(view.center, nearby.point) > Math.max(150, preferences.radius * 0.25),
    )
    const sortedCategoryFilters = useMemo(() => [...categoryFilters].sort(), [categoryFilters])
    const worldQuery = useQuery<Marker[]>({
        ...mapReadOptions,
        staleTime: 60_000,
        refetchInterval: (query) =>
            query.state.data && query.state.data.length >= MAX_CACHED_PUBLIC_MARKERS
                ? false
                : 60_000,
        refetchOnWindowFocus: (query) =>
            !(query.state.data && query.state.data.length >= MAX_CACHED_PUBLIC_MARKERS),
        queryKey: [...publicKeys.markers(), 'world', language],
        enabled: preloadWorld,
        queryFn: async ({ signal }) => {
            const fetched = await reads.readViewport(
                { ...WORLD_BOUNDS, categories: [] },
                language,
                signal,
            )
            return [...new Map(fetched.map((marker) => [marker.id, marker])).values()]
        },
    })
    const worldWarm = Boolean(
        preloadWorld && worldQuery.isSuccess && worldQuery.data.length < MAX_CACHED_PUBLIC_MARKERS,
    )
    const mapQuery = useQuery<Marker[]>({
        ...mapReadOptions,
        queryKey: [
            ...publicKeys.markers(),
            'viewport-set',
            language,
            viewport?.scale ?? null,
            viewport?.bounds ?? null,
            ...sortedCategoryFilters,
        ],
        enabled: viewport !== null && (!worldWarm || categoryFilters.length > 0),
        // Keep existing pins during a region update, but never show an old
        // language's DTOs while loading another language.
        placeholderData: (previous, query) =>
            query?.queryKey[3] === language ? previous : undefined,
        queryFn: async ({ signal }) => {
            const batches = await Promise.all(
                viewport!.bounds.map((bounds) =>
                    reads.readViewport(
                        { ...bounds, categories: [...categoryFilters] },
                        language,
                        signal,
                    ),
                ),
            )
            return [...new Map(batches.flat().map((marker) => [marker.id, marker])).values()]
        },
    })
    // Maintain a per-language cross-city public marker pool hydrated instantly
    // from localStorage on cold load and incrementally updated on each confirmed
    // unfiltered viewport or global preload response. Only public viewport reads
    // feed this pool so owner-private detail data can never leak into public pins.
    const [cachedPool, setCachedPool] = useState<{
        language: Language
        markers: readonly Marker[]
    }>(() => ({
        language,
        markers: readCachedPublicPlaces(language),
    }))
    const cachedPoolRef = useRef(cachedPool)
    cachedPoolRef.current = cachedPool
    useEffect(() => {
        if (cachedPoolRef.current.language === language) return
        const next = { language, markers: readCachedPublicPlaces(language) }
        cachedPoolRef.current = next
        setCachedPool(next)
    }, [language])
    useEffect(() => {
        if (!preloadWorld || !worldQuery.isSuccess) return
        // Once the global public catalog reaches the cap, stop overwriting the
        // local pool with truncated worldwide lowest-ID pins and let viewport
        // queries manage the user's active regions instead.
        if (worldQuery.data.length >= MAX_CACHED_PUBLIC_MARKERS) return
        const existing =
            cachedPoolRef.current.language === language ? cachedPoolRef.current.markers : []
        const merged = mergePublicMarkerPool(existing, worldQuery.data, [WORLD_BOUNDS])
        const next = { language, markers: merged }
        cachedPoolRef.current = next
        setCachedPool(next)
        writeCachedPublicPlaces(language, merged)
    }, [preloadWorld, worldQuery.isSuccess, worldQuery.dataUpdatedAt, worldQuery.data, language])
    useEffect(() => {
        // A placeholder is the previous window's data marked as success; it is
        // not a freshly confirmed result and must not overwrite the retained
        // pool (which would also defeat 404 pruning). Filtered queries stay scoped
        // to `mapQuery.data` and do not pollute the unfiltered public cache.
        if (!mapQuery.isSuccess || mapQuery.isPlaceholderData || categoryFilters.length > 0) return
        const replacingBounds = viewport?.bounds ?? []
        const existing =
            cachedPoolRef.current.language === language ? cachedPoolRef.current.markers : []
        const merged = mergePublicMarkerPool(existing, mapQuery.data, replacingBounds)
        const next = { language, markers: merged }
        cachedPoolRef.current = next
        setCachedPool(next)
        writeCachedPublicPlaces(language, merged)
    }, [
        mapQuery.isSuccess,
        mapQuery.isPlaceholderData,
        mapQuery.dataUpdatedAt,
        mapQuery.data,
        categoryFilters.length,
        viewport,
        language,
    ])
    const nearbyFilters = nearby
        ? {
              lat: Math.round(nearby.point.lat * 1e6) / 1e6,
              lng: Math.round(nearby.point.lng * 1e6) / 1e6,
              radius: preferences.radius,
              category: nearby.category,
          }
        : null
    const nearbyQuery = useQuery({
        ...readOptions,
        queryKey: nearbyFilters
            ? publicKeys.nearby(language, nearbyFilters)
            : ['public', 'nearby-idle'],
        enabled: nearbyFilters !== null && !term,
        queryFn: ({ signal }) => reads.readNearby(nearbyFilters!, language, signal),
    })
    const searchQuery = useQuery({
        ...readOptions,
        queryKey: publicKeys.search(language, { query }),
        enabled: !!query && query === term,
        queryFn: ({ signal }) => reads.readSearch(query, language, signal),
    })
    const checkingSession = !!session.store && (session.busy || session.status === 'checking')
    const id = parseMarkerId(rawMarkerId)
    const detailQuery = useQuery({
        ...readOptions,
        queryKey: scope
            ? privateKeys.detail(scope, language, id ?? '')
            : publicKeys.anonymousDetail(language, id ?? ''),
        enabled: id !== null && !checkingSession,
        queryFn: ({ signal }) =>
            scope && session.store
                ? session.store.runPrivate(scope, (s) => readAccountPlace(id!, language, s), signal)
                : reads.readPublicPlace(id!, language, signal),
    })
    const unavailable = detailQuery.error instanceof ApiError && detailQuery.error.status === 404
    useEffect(() => {
        if (!id || !unavailable) return
        const lists = {
            predicate: (query: { queryKey: readonly unknown[] }) =>
                query.queryKey[0] === 'public' &&
                query.queryKey[1] === 'markers' &&
                query.queryKey[2] !== 'detail',
        }
        // Cancel pre-404 responses, remove the stale item from caches, the
        // cross-city memory pool, and localStorage, then allow fresh public
        // reads to restore it if it becomes visible again.
        evictCachedPublicPlace(id)
        setCachedPool((previous) => ({
            ...previous,
            markers: previous.markers.filter((marker) => String(marker.id) !== id),
        }))
        void client.cancelQueries(lists).then(() => {
            client.setQueriesData<Marker[]>(lists, (data) =>
                data?.filter((marker) => String(marker.id) !== id),
            )
            void client.invalidateQueries(lists)
        })
    }, [client, id, unavailable, language])
    const activeMapQuery = worldWarm && categoryFilters.length === 0 ? worldQuery : mapQuery
    const activeQuery = term ? searchQuery : nearby ? nearbyQuery : activeMapQuery
    const debouncing = !!term && term !== query
    const sameLanguagePool =
        cachedPool.language === language ? cachedPool.markers : ([] as readonly Marker[])
    const allResults: readonly Marker[] = useMemo(() => {
        if (debouncing) return []
        let source: readonly Marker[]
        if (term || nearby) {
            source = activeQuery.data ?? []
        } else if (categoryFilters.length > 0) {
            source =
                mapQuery.data ??
                (worldWarm ? (worldQuery.data ?? sameLanguagePool) : sameLanguagePool)
        } else if (worldWarm) {
            source = worldQuery.data ?? sameLanguagePool
        } else if (mapQuery.isSuccess && !mapQuery.isPlaceholderData) {
            source = mergePublicMarkerPool(sameLanguagePool, mapQuery.data, viewport?.bounds ?? [])
        } else {
            source = sameLanguagePool.length > 0 ? sameLanguagePool : (mapQuery.data ?? [])
        }
        const raw = source.filter((marker) => !(unavailable && String(marker.id) === id))
        if (!categoryFilters.length && !openNowOnly) return raw
        const filtered = raw.filter((marker) => {
            if (categoryFilters.length) {
                const cats = marker.categories?.length ? marker.categories : [marker.category]
                if (!cats.some((cat) => categoryFilters.includes(cat))) return false
            }
            if (openNowOnly) {
                // Exclude only confirmed-closed places so facilities with free-text
                // hours notes or missing timezone metadata never vanish falsely.
                if (openingStatus(marker, clockNow) === 'closed') return false
            }
            return true
        })
        if (!openNowOnly) return filtered
        const rank = (marker: Marker) => {
            const status = openingStatus(marker, clockNow)
            return status === 'open' || status === 'closing-soon' ? 0 : 1
        }
        return [...filtered].sort((a, b) => rank(a) - rank(b))
    }, [
        debouncing,
        term,
        nearby,
        activeQuery.data,
        mapQuery.data,
        mapQuery.isSuccess,
        mapQuery.isPlaceholderData,
        worldWarm,
        worldQuery.data,
        sameLanguagePool,
        viewport,
        unavailable,
        id,
        categoryFilters,
        openNowOnly,
        clockNow,
    ])
    const results = useMemo(() => {
        if (!clusterIds) return allResults
        const ids = new Set(clusterIds)
        return allResults.filter((marker) => ids.has(marker.id))
    }, [allResults, clusterIds])
    const mode = clusterIds ? 'cluster' : term ? 'search' : nearby ? 'nearby' : 'map'
    // React Query keeps the query pending while it waits to retry after the
    // first failure, so `error` is still null. Surface `failureReason` early so
    // a timed-out read shows the actionable notice (with `Try again`) at ~30s
    // instead of a silently empty map for up to ~60s.
    const retrying = activeQuery.failureCount > 0 && activeQuery.isPending
    const readFailure = readError(retrying ? activeQuery.failureReason : activeQuery.error)
    // A slow read with nothing already on screen needs a progress hint; once a
    // result or an error arrives it is gone.
    const slowPending = useSlowPending(activeQuery.isFetching)
    const loading = !debouncing && slowPending && allResults.length === 0 && !readFailure
    const state: PlaceReadState = {
        pending: debouncing || activeQuery.isPending,
        error: debouncing ? null : readFailure,
        retry: () => {
            void activeQuery.refetch()
        },
        loading,
    }
    const detailState: PlaceReadState = {
        retryable: id !== null && !unavailable,
        pending: id !== null && detailQuery.isPending,
        error:
            rawMarkerId !== null && id === null
                ? 'This place link is invalid.'
                : readError(detailQuery.error),
        retry: () => {
            if (id) void detailQuery.refetch()
        },
    }
    return {
        language,
        view,
        onView,
        search,
        setSearch,
        mode,
        nearby: nearby ? { ...nearby, radius: preferences.radius } : null,
        chooseCategory,
        refreshNearbyHere,
        canSearchNearbyHere,
        categoryFilters,
        openNowOnly,
        hasActiveFilters,
        filterEvent,
        isPlaceholder: activeQuery.isPlaceholderData,
        toggleCategoryFilter,
        toggleOpenNow,
        clearFilters,
        results,
        markers: results,
        state,
        detail: unavailable ? undefined : detailQuery.data,
        detailState,
        selectedId: id,
        focus,
        focusPoint,
        location,
        listPositions,
        clusterIds,
        showCluster: (ids: number[] | null) => {
            setClusterIds(ids)
        },
        clearResults: () => {
            setSearchState('')
            setNearby(null)
            setClusterIds(null)
        },
    }
}
export type PlaceBrowse = ReturnType<typeof usePlaceBrowse>
