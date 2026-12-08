import { afterEach, expect, it } from 'vitest'
import { syntheticPlace } from '@/features/dev/placeFixtures'
import {
    evictCachedPublicPlace,
    mergePublicMarkerPool,
    readCachedPublicPlaces,
    saveCachedPublicPlaces,
} from './publicPlaceCache'

afterEach(() => {
    localStorage.clear()
})

it('stores only approved public markers per language and merges across cities', () => {
    const shanghai = syntheticPlace({ id: 1, lat: 31.23, lng: 121.47, title: 'Shanghai' })
    const beijing = syntheticPlace({ id: 2, lat: 39.9, lng: 116.4, title: 'Beijing' })
    const privatePending = syntheticPlace({
        id: 3,
        lat: 31.23,
        lng: 121.47,
        isPublic: false,
        reviewStatus: 'PENDING',
    })
    const shanghaiBounds = [{ minLat: 31, maxLat: 32, minLng: 121, maxLng: 122 }]
    const beijingBounds = [{ minLat: 39, maxLat: 40.5, minLng: 116, maxLng: 117 }]

    saveCachedPublicPlaces('zh', [shanghai, privatePending], shanghaiBounds)
    expect(readCachedPublicPlaces('zh').map((m) => m.id)).toEqual([1])
    expect(readCachedPublicPlaces('en')).toEqual([])

    saveCachedPublicPlaces('zh', [beijing], beijingBounds)
    expect(readCachedPublicPlaces('zh').map((m) => m.id)).toEqual([2, 1])

    // Authoritative empty refresh of Beijing drops Beijing #2 while preserving Shanghai #1.
    saveCachedPublicPlaces('zh', [], beijingBounds)
    expect(readCachedPublicPlaces('zh').map((m) => m.id)).toEqual([1])
})

it('evicts 404 markers across all languages and recovers cleanly from corrupt storage', () => {
    const placeZh = syntheticPlace({ id: 42, title: '公开点位' })
    const placeEn = syntheticPlace({ id: 42, title: 'Public place' })
    saveCachedPublicPlaces('zh', [placeZh])
    saveCachedPublicPlaces('en', [placeEn])

    evictCachedPublicPlace('42')
    expect(readCachedPublicPlaces('zh')).toEqual([])
    expect(readCachedPublicPlaces('en')).toEqual([])

    localStorage.setItem('lycoris.public-places.v1.zh', '{corrupt json')
    expect(readCachedPublicPlaces('zh')).toEqual([])

    const merged = mergePublicMarkerPool(
        [syntheticPlace({ id: 1 }), syntheticPlace({ id: 2 })],
        [syntheticPlace({ id: 2, title: 'Fresh' })],
    )
    expect(merged.map((m) => `${m.id}:${m.title}`)).toEqual(['2:Fresh', '1:Synthetic place 1'])
})
