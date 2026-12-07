import { useSyncExternalStore } from 'react'
import type { Marker } from '@/shared/api/markers'

type Hours = Pick<Marker, 'openTimeStart' | 'openTimeEnd' | 'hoursTimezone' | 'openingHoursNote'>
export type OpeningStatus = 'unknown' | 'scheduled' | 'open' | 'closed' | 'closing-soon'
const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/
const seconds = (time: string) => Number(time.slice(0, 2)) * 3600 + Number(time.slice(3)) * 60
const formatterCache = new Map<string, Intl.DateTimeFormat | null>()

function getTimezoneFormatter(timeZone: string): Intl.DateTimeFormat | null {
    if (formatterCache.has(timeZone)) return formatterCache.get(timeZone)!
    let formatter: Intl.DateTimeFormat | null = null
    try {
        formatter = new Intl.DateTimeFormat('en-GB', {
            timeZone,
            hourCycle: 'h23',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
        })
    } catch {
        formatter = null
    }
    if (formatterCache.size > 64) formatterCache.clear()
    formatterCache.set(timeZone, formatter)
    return formatter
}

/** Same daily/overnight and equal-time (24h) semantics as the Rust API. */
export function openingStatus(place: Hours | null | undefined, now: Date): OpeningStatus {
    if (place?.openingHoursNote?.trim()) return 'scheduled'
    const start = place?.openTimeStart,
        end = place?.openTimeEnd
    if (!start || !end || !timePattern.test(start) || !timePattern.test(end)) return 'unknown'
    if (start === end) return 'open'
    // Never use the viewer's time zone to infer a distant place's availability.
    if (!place?.hoursTimezone || !Number.isFinite(now.getTime())) return 'scheduled'
    const formatter = getTimezoneFormatter(place.hoursTimezone)
    if (!formatter) return 'scheduled'
    let current: number
    try {
        const parts = formatter.formatToParts(now)
        const part = (name: string) => Number(parts.find((item) => item.type === name)?.value)
        current = part('hour') * 3600 + part('minute') * 60 + part('second')
        if (!Number.isFinite(current)) return 'scheduled'
    } catch {
        return 'scheduled'
    }
    const from = seconds(start),
        to = seconds(end)
    const open = from < to ? current >= from && current < to : current >= from || current < to
    if (!open) return 'closed'
    const remaining = (to - current + 86400) % 86400
    return remaining > 0 && remaining <= 30 * 60 ? 'closing-soon' : 'open'
}
export function hoursStatusLabel(status: OpeningStatus): string {
    return status === 'open' || status === 'closing-soon'
        ? 'Open now'
        : status === 'closed'
          ? 'Closed now'
          : ''
}

// One shared minute clock prevents N independent timers/listeners when rendering
// large place lists while still resyncing immediately on tab visibility or BFCache.
let clockNow = new Date(Date.now())
let clockTimer: ReturnType<typeof setTimeout> | undefined
const clockListeners = new Set<() => void>()

function emitClock() {
    clearTimeout(clockTimer)
    clockNow = new Date(Date.now())
    for (const listener of clockListeners) listener()
    if (clockListeners.size > 0) {
        clockTimer = setTimeout(emitClock, Math.max(1000, 60000 - (Date.now() % 60000)))
    }
}

function onClockVisibility() {
    if (document.visibilityState === 'visible') emitClock()
}

function subscribeClock(listener: () => void) {
    const first = clockListeners.size === 0
    clockListeners.add(listener)
    if (first) {
        clockNow = new Date(Date.now())
        listener()
        clockTimer = setTimeout(emitClock, Math.max(1000, 60000 - (Date.now() % 60000)))
        if (typeof document !== 'undefined')
            document.addEventListener('visibilitychange', onClockVisibility)
        if (typeof window !== 'undefined') window.addEventListener('pageshow', emitClock)
    }
    return () => {
        clockListeners.delete(listener)
        if (clockListeners.size === 0) {
            clearTimeout(clockTimer)
            clockTimer = undefined
            if (typeof document !== 'undefined')
                document.removeEventListener('visibilitychange', onClockVisibility)
            if (typeof window !== 'undefined') window.removeEventListener('pageshow', emitClock)
        }
    }
}

const noopSubscribe = () => () => {}

export function useOpeningClock(enabled = true): Date {
    return useSyncExternalStore(
        enabled ? subscribeClock : noopSubscribe,
        () => clockNow,
        () => clockNow,
    )
}

export function useOpeningStatus(place: Hours | null | undefined): OpeningStatus {
    const now = useOpeningClock()
    return openingStatus(place, now)
}
