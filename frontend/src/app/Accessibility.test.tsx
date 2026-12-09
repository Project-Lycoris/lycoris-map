import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { LanguageProvider } from '@/shared/i18n'
import { SessionProvider } from '@/features/auth/SessionProvider'
import { PreferencesProvider, PREFERENCES_KEY } from '@/features/preferences/PreferencesProvider'
import { SettingsContent } from '@/features/preferences/Settings'
import { syntheticPlace, syntheticPlaces } from '@/features/dev/placeFixtures'
import { MapPage } from './MapPage'
import { PlaceActions } from '@/features/places/PlaceActions'
import { PlaceGallery } from '@/features/places/PlaceGallery'
import { ContributionForm, emptyContributionDraft } from '@/layouts/ContributionForm'
import { UiLanguage } from '@/shared/i18n/ui'
import { AccountField } from '@/features/auth/accountFields'
import {
    compactPlaceIcons,
    placeIcons,
    selectedPlaceIcons,
    locationTargetIcon,
} from '@/features/map/placeIcons'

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
    vi.useRealTimers()
})

function mountMapPage(
    url: string,
    mobile = false,
    customPlaces?: ReturnType<typeof syntheticPlace>[],
) {
    vi.stubGlobal('innerWidth', mobile ? 375 : 1440)
    vi.stubGlobal('matchMedia', () => ({
        matches: mobile,
        addEventListener: () => {},
        removeEventListener: () => {},
    }))
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(
        () => [{ width: 100, height: 40 }] as unknown as DOMRectList,
    )
    const places = customPlaces ?? [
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

it('renders skip links that move focus, quick language toggle, and high-contrast toggle above login', async () => {
    mountMapPage('/?lang=en')
    const skipControls = screen.getByRole('link', { name: 'Skip to map controls' })
    const skipSearch = screen.getByRole('link', { name: 'Skip to search and places' })
    expect(skipSearch).toBeInTheDocument()
    fireEvent.click(skipControls)
    expect(document.getElementById('map-source')).toHaveFocus()

    // Skip to search on initial desktop opens Search and focuses the search input.
    fireEvent.click(skipSearch)
    await waitFor(() => expect(document.getElementById('desktop-search-input')).toHaveFocus())

    // Quick toggles live inside desktop-nav-footer right above the login area.
    const footer = document.querySelector('.desktop-nav-footer')!
    const contrastButton = within(footer as HTMLElement).getByRole('button', {
        name: 'High contrast mode',
    })
    expect(contrastButton).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(contrastButton)
    expect(contrastButton).toHaveAttribute('aria-pressed', 'true')
    expect(document.documentElement.getAttribute('data-contrast')).toBe('high')
    expect(JSON.parse(localStorage.getItem(PREFERENCES_KEY)!)).toMatchObject({
        highContrast: true,
    })

    // Turning high contrast back off writes explicit 'standard' so OS prefers-contrast: more can be overridden.
    fireEvent.click(contrastButton)
    expect(contrastButton).toHaveAttribute('aria-pressed', 'false')
    expect(document.documentElement.getAttribute('data-contrast')).toBe('standard')
})

it('skip links focus panel heading on desktop details and collapse mobile full sheet for map controls', async () => {
    mountMapPage('/maps?panel=details&markerId=1&lang=en')
    const heading = await screen.findByRole('heading', { name: 'Metro Restroom' })
    // Move focus away first, then click Skip to search and places — must land on heading, not Edit/Close.
    document.getElementById('map-source')!.focus()
    fireEvent.click(screen.getByRole('link', { name: 'Skip to search and places' }))
    expect(heading).toHaveFocus()

    cleanup()
    mountMapPage('/?lang=en&snap=full', true)
    expect(document.getElementById('map-shell')).toHaveAttribute('data-snap', 'full')
    fireEvent.click(screen.getByRole('link', { name: 'Skip to map controls' }))
    await waitFor(() =>
        expect(document.getElementById('map-shell')).toHaveAttribute('data-snap', 'collapsed'),
    )
    await waitFor(() => expect(document.getElementById('map-source')).toHaveFocus())
})

it('applies dark theme, large text scale, and accessible switch labeling in Display settings', () => {
    render(
        <MemoryRouter>
            <LanguageProvider override="en">
                <PreferencesProvider>
                    <SettingsContent panel="display" />
                </PreferencesProvider>
            </LanguageProvider>
        </MemoryRouter>,
    )
    fireEvent.click(screen.getByRole('radio', { name: 'Dark' }))
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')

    fireEvent.click(screen.getByRole('radio', { name: 'Large' }))
    expect(document.documentElement.getAttribute('data-text-scale')).toBe('large')

    // Visible "Off"/"On" badge is aria-hidden so the switch name stays clean.
    const contrastSwitch = screen.getByRole('switch', { name: 'High contrast mode' })
    expect(contrastSwitch).toHaveAttribute('aria-checked', 'false')
    fireEvent.click(contrastSwitch)
    expect(contrastSwitch).toHaveAttribute('aria-checked', 'true')
    expect(document.documentElement.getAttribute('data-contrast')).toBe('high')
})

it('filters map markers by category, announces outside group, and retains focus on Clear filters', async () => {
    mountMapPage('/?lang=en')
    await waitFor(() => expect(document.querySelector('#map-place-1')).not.toBeNull())
    expect(document.querySelector('#map-place-2')).not.toBeNull()

    const filterGroup = screen.getByRole('group', { name: 'Filter map places' })
    expect(filterGroup).toBeInTheDocument()

    const toiletFilter = screen.getByRole('button', { name: 'Filter: Accessible Toilets' })
    fireEvent.click(toiletFilter)
    expect(toiletFilter).toHaveAttribute('aria-pressed', 'true')
    await waitFor(() => expect(document.querySelector('#map-place-2')).toBeNull())
    expect(document.querySelector('#map-place-1')).not.toBeNull()

    const status = await screen.findByText('Showing 1 matching places')
    expect(status.closest('[role="group"]')).toBeNull()

    // Select a category with zero matching markers and verify clear resets & moves focus cleanly.
    fireEvent.click(toiletFilter)
    fireEvent.click(screen.getByRole('button', { name: 'Filter: Medical Institutions' }))
    await waitFor(() => expect(document.querySelector('#map-place-1')).toBeNull())
    expect(await screen.findByText('Showing 0 matching places')).toBeInTheDocument()

    const clearButton = screen.getByRole('button', { name: 'Clear filters' })
    clearButton.focus()
    fireEvent.click(clearButton)
    expect(toiletFilter).toHaveFocus()
    await waitFor(() => expect(document.querySelector('#map-place-2')).not.toBeNull())
    expect(await screen.findByText('Filters cleared')).toBeInTheDocument()
})

it('Open now filter excludes confirmed-closed places and labels unknown/scheduled hours clearly', async () => {
    // 14:00 Asia/Shanghai (06:00 UTC): 08:00-20:00 is open, 01:00-02:00 is closed.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-06T06:00:00Z') })
    const places = [
        syntheticPlace({
            id: 10,
            title: 'Confirmed Open Restroom',
            openTimeStart: '08:00',
            openTimeEnd: '20:00',
            hoursTimezone: 'Asia/Shanghai',
        }),
        syntheticPlace({
            id: 11,
            title: 'Confirmed Closed Restroom',
            openTimeStart: '01:00',
            openTimeEnd: '02:00',
            hoursTimezone: 'Asia/Shanghai',
        }),
        syntheticPlace({
            id: 12,
            title: 'Note Hours Restroom',
            openingHoursNote: 'Weekdays 8:00-17:00, ring bell',
            openTimeStart: null,
            openTimeEnd: null,
        }),
        syntheticPlace({
            id: 13,
            title: 'No Timezone Restroom',
            openTimeStart: '08:00',
            openTimeEnd: '20:00',
            hoursTimezone: undefined,
        }),
        syntheticPlace({
            id: 14,
            title: 'Unknown Hours Restroom',
            openTimeStart: null,
            openTimeEnd: null,
            openingHoursNote: null,
        }),
    ]
    mountMapPage('/?lang=en', false, places)
    await waitFor(() => expect(document.querySelector('#map-place-11')).not.toBeNull())

    fireEvent.click(screen.getByRole('button', { name: 'Filter: Open now' }))
    await waitFor(() => expect(document.querySelector('#map-place-11')).toBeNull())
    expect(document.querySelector('#map-place-10')).not.toBeNull()
    expect(document.querySelector('#map-place-12')).not.toBeNull()
    expect(document.querySelector('#map-place-13')).not.toBeNull()
    expect(document.querySelector('#map-place-14')).toHaveAttribute(
        'aria-label',
        expect.stringContaining('Hours unknown'),
    )
    expect(document.querySelector('#map-place-12')).toHaveAttribute(
        'aria-label',
        expect.stringContaining('Check hours'),
    )
})

it('gives every pin category a distinct interior symbol and distinct target pin', () => {
    const stripPaint = (iconUrl: string) =>
        decodeURIComponent(iconUrl.replace(/^data:image\/svg\+xml,/, ''))
            .replace(/fill="[^"]*"/g, 'fill="X"')
            .replace(/stroke="[^"]*"/g, 'stroke="X"')

    const pinGeometries = new Set([
        stripPaint(placeIcons.accessible_toilet.options.iconUrl),
        stripPaint(placeIcons.baby_room.options.iconUrl),
        stripPaint(placeIcons.friendly_clinic.options.iconUrl),
        stripPaint(placeIcons.self_definition.options.iconUrl),
        stripPaint(locationTargetIcon.options.iconUrl),
    ])
    expect(pinGeometries.size).toBe(5)
    expect(selectedPlaceIcons.accessible_toilet.options.iconUrl).not.toBe(
        placeIcons.accessible_toilet.options.iconUrl,
    )
    expect(selectedPlaceIcons.accessible_toilet.options.className).toContain('is-selected')

    // Compact overview icons must also remain distinguishable by shape alone (WCAG 1.4.1).
    const compactDecoded = {
        accessible_toilet: decodeURIComponent(
            compactPlaceIcons.accessible_toilet.options.iconUrl.replace(
                /^data:image\/svg\+xml,/,
                '',
            ),
        ),
        baby_room: decodeURIComponent(
            compactPlaceIcons.baby_room.options.iconUrl.replace(/^data:image\/svg\+xml,/, ''),
        ),
        friendly_clinic: decodeURIComponent(
            compactPlaceIcons.friendly_clinic.options.iconUrl.replace(/^data:image\/svg\+xml,/, ''),
        ),
        self_definition: decodeURIComponent(
            compactPlaceIcons.self_definition.options.iconUrl.replace(/^data:image\/svg\+xml,/, ''),
        ),
    }
    expect(new Set(Object.values(compactDecoded).map(stripPaint)).size).toBe(4)
    expect(compactDecoded.accessible_toilet).toContain('<circle ')
    expect(compactDecoded.baby_room).toContain('<rect ')
    expect(compactDecoded.friendly_clinic).toContain('<circle ')
    expect(compactDecoded.friendly_clinic).toContain('<rect ')
    expect(compactDecoded.self_definition).toContain('<path ')
    for (const icon of Object.values(compactPlaceIcons)) {
        const size = icon.options.iconSize as [number, number]
        expect(size[0]).toBeGreaterThanOrEqual(24)
        expect(size[1]).toBeGreaterThanOrEqual(24)
    }
})

it('shows single-category badge, updated date, and descriptive photo alt text', async () => {
    mountMapPage('/maps?panel=details&markerId=1&lang=en')
    await screen.findByRole('heading', { name: 'Metro Restroom' })
    const tags = document.querySelector('.place-tags')!
    expect(tags).toHaveTextContent('Accessible Toilets')
    expect(screen.getByText(/Last updated/)).toBeInTheDocument()
    const img = screen.getByRole('img', { name: 'Photo of Metro Restroom' })
    expect(img).toBeInTheDocument()
})

it('opens lightbox, keeps focus on aria-disabled Next, supports Arrow keys, and restores focus on Escape', async () => {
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
    expect(screen.getByRole('group', { name: 'Photos' })).toBeInTheDocument()
    const expandButton = screen.getByRole('button', { name: 'View full-size photo' })
    fireEvent.click(expandButton)
    const dialog = await screen.findByRole('dialog', { name: 'Full-size photo' })
    expect(within(dialog).getByRole('button', { name: 'Close full-size photo' })).toHaveFocus()
    expect(
        within(dialog).getByRole('img', { name: 'Photo of East Gate Restroom (1 of 2)' }),
    ).toBeInTheDocument()
    const nextButton = within(dialog).getByRole('button', { name: 'Next photo' })
    nextButton.focus()
    fireEvent.click(nextButton)
    expect(
        within(dialog).getByRole('img', { name: 'Photo of East Gate Restroom (2 of 2)' }),
    ).toBeInTheDocument()
    // Next uses aria-disabled so keyboard focus stays put instead of falling out of the modal.
    expect(nextButton).toHaveAttribute('aria-disabled', 'true')
    expect(nextButton).toHaveFocus()
    // ArrowLeft navigates back inside the lightbox.
    fireEvent.keyDown(dialog, { key: 'ArrowLeft' })
    expect(
        within(dialog).getByRole('img', { name: 'Photo of East Gate Restroom (1 of 2)' }),
    ).toBeInTheDocument()
    fireEvent.keyDown(dialog, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(expandButton).toHaveFocus()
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

it('supports clean password reveal button without conflicting aria-pressed and 24h contribution preset', () => {
    render(
        <UiLanguage language="en">
            <AccountField label="Password" type="password" value="secret" onChange={() => {}} />
        </UiLanguage>,
    )
    const input = screen.getByLabelText('Password', { exact: true }) as HTMLInputElement
    expect(input.type).toBe('password')
    const toggle = screen.getByRole('button', { name: 'Show password' })
    expect(toggle).not.toHaveAttribute('aria-pressed')
    fireEvent.click(toggle)
    expect(input.type).toBe('text')
    const hide = screen.getByRole('button', { name: 'Hide password' })
    expect(hide).not.toHaveAttribute('aria-pressed')

    cleanup()
    const onChange = vi.fn()
    const { rerender } = render(
        <UiLanguage language="en">
            <ContributionForm
                draft={emptyContributionDraft}
                onChange={onChange}
                close={() => {}}
                point={{ lat: 31.23, lng: 121.47 }}
            />
        </UiLanguage>,
    )
    const open24h = screen.getByRole('button', { name: 'Open 24 hours' })
    fireEvent.click(open24h)
    expect(onChange).toHaveBeenCalledWith(
        expect.objectContaining({
            openingHour: '00',
            openingMinute: '00',
            closingHour: '00',
            closingMinute: '00',
        }),
    )
    const filledDraft = {
        ...emptyContributionDraft,
        openingHour: '00',
        openingMinute: '00',
        closingHour: '00',
        closingMinute: '00',
    }
    rerender(
        <UiLanguage language="en">
            <ContributionForm
                draft={filledDraft}
                onChange={onChange}
                close={() => {}}
                point={{ lat: 31.23, lng: 121.47 }}
            />
        </UiLanguage>,
    )
    // Open 24 hours toggles off when already active.
    onChange.mockClear()
    fireEvent.click(open24h)
    expect(onChange).toHaveBeenCalledWith(
        expect.objectContaining({
            openingHour: '',
            openingMinute: '',
            closingHour: '',
            closingMinute: '',
        }),
    )
    // Clear hours moves focus back to Open 24 hours before unmounting.
    const clearHours = screen.getByRole('button', { name: 'Clear hours' })
    clearHours.focus()
    fireEvent.click(clearHours)
    expect(open24h).toHaveFocus()
})

it('keeps mobile notices mounted when the sheet is expanded to full', () => {
    const { container } = mountMapPage('/?lang=en&snap=full', true)
    expect(document.getElementById('map-shell')).toHaveAttribute('data-snap', 'full')
    expect(container.querySelector('.map-notices')).not.toBeNull()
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

it('shows and dismisses the session-expired notice when /api/me transitions to 401', async () => {
    vi.stubGlobal('innerWidth', 1440)
    vi.stubGlobal('matchMedia', () => ({
        matches: false,
        addEventListener: () => {},
        removeEventListener: () => {},
    }))
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(
        () => [{ width: 100, height: 40 }] as unknown as DOMRectList,
    )
    let authed = true
    let meCalls = 0
    const places = syntheticPlaces(1)
    vi.stubGlobal(
        'fetch',
        vi.fn(async (input) => {
            const parsed = new URL(String(input), 'http://localhost')
            if (parsed.pathname === '/api/me') {
                meCalls++
                if (!authed) return new Response(null, { status: 401 })
                return new Response(
                    JSON.stringify({
                        code: 0,
                        message: 'ok',
                        data: {
                            publicId: 'u-1',
                            username: 'alice',
                            email: null,
                            nickname: null,
                            pronouns: null,
                            signature: null,
                            avatarUrl: null,
                        },
                    }),
                    { headers: { 'Content-Type': 'application/json' } },
                )
            }
            return new Response(JSON.stringify(places), {
                headers: { 'Content-Type': 'application/json' },
            })
        }),
    )
    const client = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    })
    clients.push(client)
    render(
        <QueryClientProvider client={client}>
            <SessionProvider>
                <MemoryRouter initialEntries={['/?lang=en']}>
                    <LanguageProvider override="en">
                        <PreferencesProvider>
                            <MapPage />
                        </PreferencesProvider>
                    </LanguageProvider>
                </MemoryRouter>
            </SessionProvider>
        </QueryClientProvider>,
    )
    await waitFor(() => expect(meCalls).toBeGreaterThanOrEqual(1))
    await waitFor(() => expect(document.querySelector('#map-place-1')).not.toBeNull())
    // Persistent assertive live region is mounted before expiry so screen readers announce updates reliably.
    const alertRegion = document.querySelector('[data-live-region="session"]')!
    expect(alertRegion).toHaveAttribute('aria-live', 'assertive')
    expect(alertRegion).toHaveTextContent('')
    authed = false
    window.dispatchEvent(new Event('focus'))
    await waitFor(() =>
        expect(alertRegion).toHaveTextContent('Your session expired. Please log in again.'),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notification' }))
    await waitFor(() => expect(alertRegion).toHaveTextContent(''))
})

it('tracks wrapped filter bar height and mobile notice clearance to avoid obscured focus', async () => {
    let filterHeight = 112
    let noticeHeight = 68
    const observers: ResizeObserverCallback[] = []
    vi.stubGlobal(
        'ResizeObserver',
        class {
            constructor(cb: ResizeObserverCallback) {
                observers.push(cb)
            }
            observe() {}
            disconnect() {}
        },
    )
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
        this: HTMLElement,
    ) {
        if (this.classList?.contains('map-filter-bar')) return new DOMRect(0, 0, 320, filterHeight)
        if (this.classList?.contains('map-notices')) return new DOMRect(0, 0, 320, noticeHeight)
        return new DOMRect(0, 0, 100, 40)
    })

    // Desktop wrapped filter bar sets --map-filter-bar-height so .map-notices sits below row 2+.
    mountMapPage('/?lang=en', false)
    const shell = document.getElementById('map-shell')!
    expect(shell.style.getPropertyValue('--map-filter-bar-height')).toBe('112px')

    // Mobile full sheet reserves --map-notices-clearance while a notice is visible, and clears on dismiss.
    cleanup()
    noticeHeight = 68
    mountMapPage('/?lang=en&snap=full', true)
    const mobileShell = document.getElementById('map-shell')!
    expect(mobileShell.style.getPropertyValue('--map-notices-clearance')).toBe('96px')

    noticeHeight = 0
    act(() => {
        for (const cb of observers) cb([], {} as ResizeObserver)
    })
    await waitFor(() =>
        expect(mobileShell.style.getPropertyValue('--map-notices-clearance')).toBe('0px'),
    )
})

it('waits for placeholderData to settle before announcing updated category filter counts', async () => {
    vi.stubGlobal('innerWidth', 1440)
    vi.stubGlobal('matchMedia', () => ({
        matches: false,
        addEventListener: () => {},
        removeEventListener: () => {},
    }))
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(
        () => [{ width: 100, height: 40 }] as unknown as DOMRectList,
    )
    const toilet = syntheticPlace({
        id: 21,
        title: 'Station Toilet',
        category: 'accessible_toilet',
        categories: ['accessible_toilet'],
    })
    const nursing = syntheticPlace({
        id: 22,
        title: 'Mall Nursing',
        category: 'baby_room',
        categories: ['baby_room'],
    })
    let resolveBoth: ((response: Response) => void) | undefined
    vi.stubGlobal(
        'fetch',
        vi.fn((input) => {
            const parsed = new URL(String(input), 'http://localhost')
            const categories = (parsed.searchParams.get('categories') ?? '')
                .split(',')
                .filter(Boolean)
            if (categories.includes('accessible_toilet') && categories.includes('baby_room')) {
                return new Promise<Response>((resolve) => {
                    resolveBoth = resolve
                })
            }
            if (categories.includes('accessible_toilet')) {
                return Promise.resolve(
                    new Response(JSON.stringify([toilet]), {
                        headers: { 'Content-Type': 'application/json' },
                    }),
                )
            }
            return Promise.resolve(
                new Response(JSON.stringify([toilet, nursing]), {
                    headers: { 'Content-Type': 'application/json' },
                }),
            )
        }),
    )
    const client = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    })
    clients.push(client)
    render(
        <QueryClientProvider client={client}>
            <MemoryRouter initialEntries={['/?lang=en']}>
                <LanguageProvider override="en">
                    <PreferencesProvider>
                        <MapPage />
                    </PreferencesProvider>
                </LanguageProvider>
            </MemoryRouter>
        </QueryClientProvider>,
    )
    await waitFor(() => expect(document.querySelector('#map-place-21')).not.toBeNull())
    fireEvent.click(screen.getByRole('button', { name: 'Filter: Accessible Toilets' }))
    expect(await screen.findByText('Showing 1 matching places')).toBeInTheDocument()

    // Add Nursing while its viewport fetch is still in flight (placeholderData holds Toilets only).
    fireEvent.click(screen.getByRole('button', { name: 'Filter: Nursing Rooms' }))
    await waitFor(() => expect(resolveBoth).toBeDefined())
    resolveBoth!(
        new Response(JSON.stringify([toilet, nursing]), {
            headers: { 'Content-Type': 'application/json' },
        }),
    )
    expect(await screen.findByText('Showing 2 matching places')).toBeInTheDocument()
})

it('handles mobile skip links on Settings and Nearby panels, and applies OS prefers-contrast: more', async () => {
    // Mobile Settings panel: Skip to map controls closes the full-screen panel and focuses #map-source.
    mountMapPage('/maps?panel=settings&lang=en', true)
    expect(document.getElementById('map-shell')).toHaveAttribute('data-panel', 'settings')
    fireEvent.click(screen.getByRole('link', { name: 'Skip to map controls' }))
    await waitFor(() =>
        expect(document.getElementById('map-shell')).toHaveAttribute('data-snap', 'collapsed'),
    )
    await waitFor(() => expect(document.getElementById('map-source')).toHaveFocus())

    // Mobile Nearby panel: Skip to search and places focuses the Nearby heading.
    cleanup()
    mountMapPage('/maps?panel=nearby&lang=en', true)
    const nearbyHeading = await screen.findByRole('heading', { name: 'Nearby' })
    fireEvent.click(screen.getByRole('link', { name: 'Skip to search and places' }))
    expect(nearbyHeading).toHaveFocus()

    // OS prefers-contrast: more activates full data-contrast="high" and turns off in one click.
    cleanup()
    vi.stubGlobal('matchMedia', (query: string) => ({
        media: query,
        matches: query === '(prefers-contrast: more)',
        addEventListener: () => {},
        removeEventListener: () => {},
    }))
    render(
        <MemoryRouter>
            <LanguageProvider override="en">
                <PreferencesProvider>
                    <SettingsContent panel="display" />
                </PreferencesProvider>
            </LanguageProvider>
        </MemoryRouter>,
    )
    expect(document.documentElement.getAttribute('data-contrast')).toBe('high')
    const contrastSwitch = screen.getByRole('switch', { name: 'High contrast mode' })
    expect(contrastSwitch).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(contrastSwitch)
    expect(contrastSwitch).toHaveAttribute('aria-checked', 'false')
    expect(document.documentElement.getAttribute('data-contrast')).toBe('standard')
})
