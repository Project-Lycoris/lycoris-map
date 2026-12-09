import publicSecurityIcon from '@/assets/public-security-filing.png'

export type SiteFiling = {
    readonly label: string
    readonly href: string
    readonly icon: string | undefined
}

const CN_FILING_HOSTS = new Set(['lycoris-map.cn', 'www.lycoris-map.cn'])

export const cnSiteFilings: readonly SiteFiling[] = [
    {
        label: '辽ICP备2026022983号-1',
        href: 'https://beian.miit.gov.cn/',
        icon: undefined,
    },
    {
        label: '辽公网安备21030202000333号',
        href: 'https://beian.mps.gov.cn/#/query/webSearch?code=21030202000333',
        icon: publicSecurityIcon,
    },
]

/** Mainland China ICP + PSB filing numbers belong exclusively to the filed `.cn` domain. */
export function shouldShowSiteFilings(hostname: string): boolean {
    return CN_FILING_HOSTS.has(hostname.trim().toLowerCase().replace(/\.$/, ''))
}

function currentHostname(): string {
    return typeof window === 'undefined' ? '' : window.location.hostname
}

export function getSiteFilings(hostname?: string): readonly SiteFiling[] {
    const host = hostname ?? currentHostname()
    return shouldShowSiteFilings(host) ? cnSiteFilings : []
}

// Leaflet owns this HTML; only fixed application data is interpolated here.
// Returning `false` on non-CN hosts hides both the default "Leaflet" prefix and CN filings.
export function getMapAttributionPrefix(hostname?: string): string | false {
    const filings = getSiteFilings(hostname)
    if (filings.length === 0) return false
    return filings
        .map(
            ({ label, href, icon }) =>
                `<a class="site-filing-link" href="${href}" target="_blank" rel="noopener noreferrer">${icon ? `<img src="${icon}" width="11" height="12" alt="" />` : ''}${label}</a>`,
        )
        .join(' · ')
}
