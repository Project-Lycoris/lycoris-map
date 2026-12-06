import {
    createContext,
    useContext,
    useCallback,
    useEffect,
    useRef,
    useState,
    type ReactNode,
} from 'react'
import { resolveBrowserStorage } from '@/shared/i18n'
import { isMapSourceAvailable, mapSourceOrder, type MapSource } from '@/features/map/mapSources'
import { useOptionalLanguage } from '@/shared/i18n/LanguageProvider'
import type { Language } from '@/shared/i18n'

export const PREFERENCES_KEY = 'lycoris.map-preferences'
export const searchCategories = ['accessible_toilet', 'baby_room', 'friendly_clinic'] as const
export type SearchCategory = (typeof searchCategories)[number]
export type ThemePreference = 'system' | 'light' | 'dark'
export type TextScalePreference = 'default' | 'large'
export type Preferences = {
    radius: number
    category: SearchCategory
    source: MapSource
    theme: ThemePreference
    highContrast: boolean
    textScale: TextScalePreference
}
export const defaultPreferences: Preferences = {
    radius: 1000,
    category: 'accessible_toilet',
    source: 'osm',
    theme: 'system',
    highContrast: false,
    textScale: 'default',
}

type StoredPreferences = Omit<Preferences, 'source' | 'highContrast'> & {
    source?: MapSource
    highContrast?: boolean
}
const storedDefaults: StoredPreferences = {
    radius: 1000,
    category: 'accessible_toilet',
    theme: 'system',
    textScale: 'default',
}
function readOsMoreContrast(): boolean {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
    const query = '(prefers-contrast: more)'
    const media = window.matchMedia(query)
    // Ignore catch-all test stubs that omit `media`.
    return media.media === query && media.matches
}
function parseStoredPreferences(raw: string | null): StoredPreferences {
    try {
        const value: unknown = JSON.parse(raw ?? '{}')
        if (!value || typeof value !== 'object') return storedDefaults
        return {
            radius:
                'radius' in value &&
                typeof value.radius === 'number' &&
                Number.isInteger(value.radius) &&
                value.radius >= 1 &&
                value.radius <= 50000
                    ? value.radius
                    : 1000,
            category:
                'category' in value && searchCategories.some((c) => c === value.category)
                    ? (value.category as SearchCategory)
                    : 'accessible_toilet',
            theme:
                'theme' in value &&
                (value.theme === 'system' || value.theme === 'light' || value.theme === 'dark')
                    ? value.theme
                    : 'system',
            ...('highContrast' in value && typeof value.highContrast === 'boolean'
                ? { highContrast: value.highContrast }
                : {}),
            textScale:
                'textScale' in value &&
                (value.textScale === 'default' || value.textScale === 'large')
                    ? value.textScale
                    : 'default',
            ...('source' in value &&
            (value.source === 'osm' || value.source === 'tianditu' || value.source === 'tencent') &&
            isMapSourceAvailable(value.source)
                ? { source: value.source }
                : {}),
        }
    } catch {
        return storedDefaults
    }
}
export function parsePreferences(raw: string | null, language: Language = 'en'): Preferences {
    const stored = parseStoredPreferences(raw)
    return {
        ...stored,
        highContrast: stored.highContrast ?? readOsMoreContrast(),
        source: stored.source ?? mapSourceOrder(language)[0]!,
    }
}
function readPreferences(): StoredPreferences {
    try {
        return parseStoredPreferences(resolveBrowserStorage()?.getItem(PREFERENCES_KEY) ?? null)
    } catch {
        return storedDefaults
    }
}
type SourceFailure = { exhausted: boolean; id: string } | null
const Context = createContext({
    preferences: defaultPreferences,
    update: (_change: Partial<Preferences>) => {},
    reportSourceFailure: (_source: MapSource) => {},
    retrySource: () => {},
    sourceAttempt: '',
    sourceFailure: null as SourceFailure,
})
export function PreferencesProvider({ children }: { children: ReactNode }) {
    const language = useOptionalLanguage()?.language ?? 'en'
    const [stored, setStored] = useState(readPreferences)
    const [osHighContrast, setOsHighContrast] = useState(readOsMoreContrast)
    const [revision, setRevision] = useState(0)
    useEffect(() => {
        if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
        const query = '(prefers-contrast: more)'
        const media = window.matchMedia(query)
        if (media.media !== query) return
        const sync = () => setOsHighContrast(media.matches)
        sync()
        media.addEventListener?.('change', sync)
        return () => media.removeEventListener?.('change', sync)
    }, [])
    const requested = stored.source ?? mapSourceOrder(language)[0]!
    const sourceAttempt = `${language}/${requested}/${revision}`
    const latestAttempt = useRef(sourceAttempt)
    latestAttempt.current = sourceAttempt
    const [recovery, setRecovery] = useState<{ key: string; failed: MapSource[] }>({
        key: '',
        failed: [],
    })
    const failed = recovery.key === sourceAttempt ? recovery.failed : []
    const order = [requested, ...mapSourceOrder(language).filter((source) => source !== requested)]
    const available = order.find((source) => !failed.includes(source))
    const preferences: Preferences = {
        ...stored,
        highContrast: stored.highContrast ?? osHighContrast,
        source: available ?? failed.at(-1) ?? requested,
    }
    useEffect(() => {
        if (typeof document === 'undefined') return
        const root = document.documentElement
        if (preferences.theme === 'system') root.removeAttribute('data-theme')
        else root.setAttribute('data-theme', preferences.theme)
        if (preferences.highContrast) root.setAttribute('data-contrast', 'high')
        else if (stored.highContrast === false) root.setAttribute('data-contrast', 'standard')
        else root.removeAttribute('data-contrast')
        if (preferences.textScale === 'large') root.setAttribute('data-text-scale', 'large')
        else root.removeAttribute('data-text-scale')
        return () => {
            root.removeAttribute('data-theme')
            root.removeAttribute('data-contrast')
            root.removeAttribute('data-text-scale')
        }
    }, [preferences.theme, preferences.highContrast, stored.highContrast, preferences.textScale])
    const sourceFailure: SourceFailure = failed.length
        ? { exhausted: !available, id: `${sourceAttempt}/${failed.length}` }
        : null
    const retrySource = useCallback(() => setRevision((value) => value + 1), [])
    const reportSourceFailure = useCallback(
        (source: MapSource) => {
            if (latestAttempt.current !== sourceAttempt || navigator.onLine === false) return
            setRecovery((previous) => {
                const tried = previous.key === sourceAttempt ? previous.failed : []
                const candidates = [
                    requested,
                    ...mapSourceOrder(language).filter((entry) => entry !== requested),
                ]
                if (candidates.find((entry) => !tried.includes(entry)) !== source) return previous
                return { key: sourceAttempt, failed: [...tried, source] }
            })
        },
        [sourceAttempt, requested, language],
    )
    useEffect(() => {
        const changed = (event: StorageEvent) => {
            if (event.key === PREFERENCES_KEY || event.key === null) {
                setStored(readPreferences())
                retrySource()
            }
        }
        window.addEventListener('storage', changed)
        return () => window.removeEventListener('storage', changed)
    }, [retrySource])
    const update = (change: Partial<Preferences>) => {
        // Persist deliberate choices only. Radius/category edits must not turn
        // a language default or temporary failover into a permanent selection.
        const next = parseStoredPreferences(JSON.stringify({ ...stored, ...change }))
        setStored(next)
        if (change.source !== undefined) retrySource()
        try {
            resolveBrowserStorage()?.setItem(PREFERENCES_KEY, JSON.stringify(next))
        } catch {
            /* The current selection remains usable with storage disabled. */
        }
    }
    return (
        <Context
            value={{
                preferences,
                update,
                reportSourceFailure,
                retrySource,
                sourceAttempt,
                sourceFailure,
            }}
        >
            {children}
        </Context>
    )
}
export const usePreferences = () => useContext(Context)
export function rangeLabel(meters: number) {
    return meters < 1000 ? `${meters}m` : `${meters / 1000}km`
}
