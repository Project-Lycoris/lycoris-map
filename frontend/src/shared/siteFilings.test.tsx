import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { SiteFilingFooter } from '@/app/SiteFilingFooter'
import { getMapAttributionPrefix, getSiteFilings, shouldShowSiteFilings } from './siteFilings'

describe('siteFilings host gating', () => {
    it('shows mainland China ICP and PSB filings only on lycoris-map.cn hosts', () => {
        expect(shouldShowSiteFilings('lycoris-map.cn')).toBe(true)
        expect(shouldShowSiteFilings('www.lycoris-map.cn')).toBe(true)
        expect(shouldShowSiteFilings('LYCORIS-MAP.CN.')).toBe(true)

        expect(shouldShowSiteFilings('lycoris-map.com')).toBe(false)
        expect(shouldShowSiteFilings('www.lycoris-map.com')).toBe(false)
        expect(shouldShowSiteFilings('localhost')).toBe(false)
        expect(shouldShowSiteFilings('evil-lycoris-map.cn')).toBe(false)
        expect(shouldShowSiteFilings('lycoris-map.cn.attacker.com')).toBe(false)
    })

    it('returns attribution HTML on .cn and false on .com', () => {
        expect(getSiteFilings('lycoris-map.cn')).toHaveLength(2)
        const cnPrefix = getMapAttributionPrefix('lycoris-map.cn')
        expect(typeof cnPrefix).toBe('string')
        expect(cnPrefix).toContain('辽ICP备2026022983号-1')
        expect(cnPrefix).toContain('辽公网安备21030202000333号')

        expect(getSiteFilings('lycoris-map.com')).toEqual([])
        expect(getMapAttributionPrefix('lycoris-map.com')).toBe(false)
    })

    it('renders SiteFilingFooter on .cn and omits it on .com', () => {
        const { rerender, container } = render(<SiteFilingFooter hostname="lycoris-map.com" />)
        expect(container.firstChild).toBeNull()

        rerender(<SiteFilingFooter hostname="lycoris-map.cn" />)
        expect(screen.getByText('辽ICP备2026022983号-1')).toBeInTheDocument()
        expect(screen.getByText('辽公网安备21030202000333号')).toBeInTheDocument()
    })
})
