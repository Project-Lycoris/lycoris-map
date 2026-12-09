const GEO_QUERY_PARAM = 'lycoris_geo'

/**
 * Strip the one-time geo-redirect loop-breaker query parameter (`?lycoris_geo=1`)
 * from the browser URL bar without triggering navigation or dropping other parameters.
 */
export function stripGeoRedirectParam(
    loc: Pick<Location, 'pathname' | 'search' | 'hash'> = window.location,
    hist: Pick<History, 'replaceState' | 'state'> = window.history,
): boolean {
    if (!loc.search) return false
    const params = new URLSearchParams(loc.search)
    if (!params.has(GEO_QUERY_PARAM)) return false
    params.delete(GEO_QUERY_PARAM)
    const nextSearch = params.toString()
    const nextUrl = `${loc.pathname}${nextSearch ? `?${nextSearch}` : ''}${loc.hash}`
    try {
        hist.replaceState(hist.state, '', nextUrl)
        return true
    } catch {
        return false
    }
}
