import { describe, expect, it, vi } from 'vitest'
import { stripGeoRedirectParam } from './geoQuery'

describe('stripGeoRedirectParam', () => {
    it('removes only lycoris_geo while preserving other params and hash', () => {
        const replaceState = vi.fn()
        const changed = stripGeoRedirectParam(
            { pathname: '/maps', search: '?markerId=42&lycoris_geo=1&lang=en', hash: '#details' },
            { replaceState, state: { ok: true } },
        )
        expect(changed).toBe(true)
        expect(replaceState).toHaveBeenCalledWith(
            { ok: true },
            '',
            '/maps?markerId=42&lang=en#details',
        )
    })

    it('drops the trailing question mark when lycoris_geo is the only param', () => {
        const replaceState = vi.fn()
        const changed = stripGeoRedirectParam(
            { pathname: '/', search: '?lycoris_geo=1', hash: '' },
            { replaceState, state: null },
        )
        expect(changed).toBe(true)
        expect(replaceState).toHaveBeenCalledWith(null, '', '/')
    })

    it('is a no-op when lycoris_geo is absent', () => {
        const replaceState = vi.fn()
        const changed = stripGeoRedirectParam(
            { pathname: '/maps', search: '?markerId=42', hash: '' },
            { replaceState, state: null },
        )
        expect(changed).toBe(false)
        expect(replaceState).not.toHaveBeenCalled()
    })
})
