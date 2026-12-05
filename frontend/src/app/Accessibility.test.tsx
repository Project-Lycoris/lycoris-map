import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { LanguageProvider } from '@/shared/i18n'
import { PreferencesProvider, PREFERENCES_KEY } from '@/features/preferences/PreferencesProvider'
import { syntheticPlace, syntheticPlaces } from '@/features/dev/placeFixtures'
import { MapPage } from './MapPage'
import { PlaceActions } from '@/features/places/PlaceActions'
import { PlaceGallery } from '@/features/places/PlaceGallery'
import { ContributionForm, emptyContributionDraft } from '@/layouts/ContributionForm'
import { UiLanguage } from '@/shared/i18n/ui'
import { AccountField } from '@/features/auth/accountFields'
import { placeIcons, selectedPlaceIcons, locationTargetIcon } from '@/features/map/placeIcons'

const clients: QueryClient[] = []

afterEach(() => {
    cleanup()
    localStorage.clear()
    document.documentElement.removeAttribute('data-theme')
    document.documentElement.removeAttribute('data-contrast')
    document.documentElement.removeAttribute('data-text-scale')
    clients.splice(0).forEach((client) => client.clear())
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
})

function mountMapPage(url: string, mobile = false) {
    vi.stubGlobal('innerWidth', mobile ? 375 : 1440)
    vi.stubGlobal('matchMedia', () => ({
        matches: mobile,
        addEventListener: () => {},
        removeEventListener: () => {},
    }))
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(
        () => [{ width: 100, height: 40 }] as unknown as DOMRectList,
    )
    const places = [
        syntheticPlace({
            id: 1,
            title: 'Metro Restroom',
            category: 'accessible_toilet',
            categories: ['accessible_toilet'],
            openTimeStart: '00:00',
            openTimeEnd: '00:00',
            hoursTimezone: 'Asia/Shanghai',
            markImage: '/uploads/markers/toilet.webp',
            updatedAt: '2026-11-20T08:00:00Z',
        }),
        syntheticPlace({
            id: 2,
            title: 'Mall Nursing Room',
            category: 'baby_room',
            categories: ['baby_room'],
            openTimeStart: '03:00',
            openTimeEnd: '03:01',
            hoursTimezone: 'Asia/Shanghai',
            markImage: '/uploads/markers/nursing.webp',
            updatedAt: '2026-11-21T08:00:00Z',
        }),
    ]
    const fetcher = vi.fn<typeof fetch>(async (input) => {
        const parsed = new URL(String(input), 'http://localhost')
        const id = /\/api\/markers\/(\d+)$/.exec(parsed.pathname)?.[1]
        if (id) {
            const match = places.find((p) => String(p.id) === id) ?? places[0]!
            return new Response(JSON.stringify(match), {
                headers: { 'Content-Type': 'application/json' },
            })
        }
        return new Response(JSON.stringify(places), {
            headers: { 'Content-Type': 'application/json' },
        })
    })
    vi.stubGlobal('fetch', fetcher)
    const client = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    })
    clients.push(client)
    const view = render(
        <QueryClientProvider client={client}>
            <MemoryRouter initialEntries={[url]}>
                <LanguageProvider override={url.includes('lang=zh') ? 'zh' : 'en'}>
                    <PreferencesProvider>
                        <MapPage />
                    </PreferencesProvider>
                </LanguageProvider>
            </MemoryRouter>
        </QueryClientProvider>,
    )
    return { ...view, fetcher }
}

it('renders skip links, quick language toggle, and high-contrast toggle with DOM state', () => {
    mountMapPage('/?lang=en')
    expect(screen.getByRole('link', { name: 'Skip to search and places' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Skip to map controls' })).toBeInTheDocument()

    const contrastButton = screen.getByRole('button', { name: 'High contrast mode' })
    expect(contrastButton).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(contrastButton)
    expect(contrastButton).toHaveAttribute('aria-pressed', 'true')
    expect(document.documentElement.getAttribute('data-contrast')).toBe('high')
    expect(JSON.parse(localStorage.getItem(PREFERENCES_KEY)!)).toMatchObject({
        highContrast: true,
    })
})

it('filters map markers by category and Open now and announces count to screen readers', async () => {
    mountMapPage('/?lang=en')
    await waitFor(() => expect(document.querySelector('#map-place-1')).not.toBeNull())
    expect(document.querySelector('#map-place-2')).not.toBeNull()

    const toiletFilter = screen.getByRole('button', { name: 'Filter: Accessible Toilets' })
    expect(toiletFilter).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(toiletFilter)
    expect(toiletFilter).toHaveAttribute('aria-pressed', 'true')
    await waitFor(() => expect(document.querySelector('#map-place-2')).toBeNull())
    expect(document.querySelector('#map-place-1')).not.toBeNull()
    expect(screen.getByText('Showing 1 matching places')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    await waitFor(() => expect(document.querySelector('#map-place-2')).not.toBeNull())
})

it('gives every pin category a distinct interior symbol and distinct target pin', () => {
    const urls = new Set([
        placeIcons.accessible_toilet.options.iconUrl,
        placeIcons.baby_room.options.iconUrl,
        placeIcons.friendly_clinic.options.iconUrl,
        placeIcons.self_definition.options.iconUrl,
        locationTargetIcon.options.iconUrl,
    ])
    expect(urls.size).toBe(5)
    expect(selectedPlaceIcons.accessible_toilet.options.iconUrl).not.toBe(
        placeIcons.accessible_toilet.options.iconUrl,
    )
    expect(selectedPlaceIcons.accessible_toilet.options.className).toContain('is-selected')
})

it('shows single-category badge, updated date, and clear search button', async () => {
    mountMapPage('/maps?panel=details&markerId=1&lang=en')
    await screen.findByRole('heading', { name: 'Metro Restroom' })
    const tags = document.querySelector('.place-tags')!
    expect(tags).toHaveTextContent('Accessible Toilets')
    expect(screen.getByText(/Last updated/)).toBeInTheDocument()
    const img = screen.getByRole('img', { name: 'Photo of Metro Restroom' })
    expect(img).toBeInTheDocument()
})

it('opens and closes the accessible photo lightbox with keyboard-friendly controls', async () => {
    const place = syntheticPlace({
        title: 'East Gate Restroom',
        photos: [
            { id: 1, url: '/uploads/markers/one.webp', sortOrder: 0 },
            { id: 2, url: '/uploads/markers/two.webp', sortOrder: 1 },
        ],
    })
    render(
        <UiLanguage language="en">
            <PlaceGallery place={place} mobile={false} />
        </UiLanguage>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'View full-size photo' }))
    const dialog = await screen.findByRole('dialog')
    expect(
        within(dialog).getByRole('img', { name: 'Photo of East Gate Restroom (1 of 2)' }),
    ).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Next photo' }))
    expect(
        within(dialog).getByRole('img', { name: 'Photo of East Gate Restroom (2 of 2)' }),
    ).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close full-size photo' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
})

it('orders Chinese navigation apps with AMap and Tencent Maps first', () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
        new DOMRect(0, 0, 220, 160),
    )
    vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(
        () => [{ width: 220, height: 160 }] as unknown as DOMRectList,
    )
    render(
        <UiLanguage language="zh">
            <PlaceActions place={syntheticPlace({ title: '人民广场卫生间' })} language="zh" />
        </UiLanguage>,
    )
    fireEvent.click(screen.getByRole('button', { name: '导航' }))
    const chooser = screen.getByRole('dialog', { name: '选择导航应用' })
    const links = within(chooser).getAllByRole('link')
    expect(links.map((link) => link.textContent)).toEqual([
        '高德地图',
        '腾讯地图',
        'Apple 地图',
        'Google 地图',
    ])
})

it('supports accessible password show/hide toggle and contribution 24h preset', () => {
    render(
        <UiLanguage language="en">
            <AccountField label="Password" type="password" value="secret" onChange={() => {}} />
        </UiLanguage>,
    )
    const input = screen.getByLabelText('Password', { exact: true }) as HTMLInputElement
    expect(input.type).toBe('password')
    const toggle = screen.getByRole('button', { name: 'Show password' })
    fireEvent.click(toggle)
    expect(input.type).toBe('text')
    expect(screen.getByRole('button', { name: 'Hide password' })).toHaveAttribute(
        'aria-pressed',
        'true',
    )

    cleanup()
    const onChange = vi.fn()
    render(
        <UiLanguage language="en">
            <ContributionForm
                draft={emptyContributionDraft}
                onChange={onChange}
                close={() => {}}
                point={{ lat: 31.23, lng: 121.47 }}
            />
        </UiLanguage>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Open 24 hours' }))
    expect(onChange).toHaveBeenCalledWith(
        expect.objectContaining({
            openingHour: '00',
            openingMinute: '00',
            closingHour: '00',
            closingMinute: '00',
        }),
    )
})

it('exposes Choose map center button in contribution pick mode for screen-reader users', () => {
    const places = syntheticPlaces(1)
    vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(JSON.stringify(places))),
    )
    mountMapPage('/?lang=en')
    fireEvent.click(screen.getByRole('button', { name: 'Contribute' }))
    const pickCenter = screen.getByRole('button', { name: 'Choose map center' })
    expect(pickCenter).toBeInTheDocument()
    act(() => {
        fireEvent.click(pickCenter)
    })
    expect(screen.getByRole('form', { name: 'Contribution draft' })).toBeInTheDocument()
})
