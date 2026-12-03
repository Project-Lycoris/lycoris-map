/**
 * Combines abort signals (and an optional timeout) without relying on
 * `AbortSignal.any` or `AbortSignal.timeout`, keeping Safari / iOS < 17.4 working.
 */
export function combineSignals(
    signals: ReadonlyArray<AbortSignal | undefined>,
    timeoutMs?: number,
): { signal: AbortSignal; cleanup: () => void } {
    const controller = new AbortController()
    const cleanups: Array<() => void> = []
    let cleaned = false

    const cleanup = () => {
        if (cleaned) return
        cleaned = true
        for (const fn of cleanups) fn()
        cleanups.length = 0
    }

    const abortFrom = (source: AbortSignal) => {
        if (!controller.signal.aborted) {
            controller.abort(source.reason)
        }
        cleanup()
    }

    for (const source of signals) {
        if (!source) continue
        if (source.aborted) {
            abortFrom(source)
            return { signal: controller.signal, cleanup }
        }
        const onAbort = () => abortFrom(source)
        source.addEventListener('abort', onAbort, { once: true })
        cleanups.push(() => source.removeEventListener('abort', onAbort))
    }

    if (timeoutMs !== undefined) {
        const timer = setTimeout(() => {
            if (!controller.signal.aborted) {
                controller.abort(new DOMException('The operation timed out.', 'TimeoutError'))
            }
            cleanup()
        }, timeoutMs)
        cleanups.push(() => clearTimeout(timer))
    }

    return { signal: controller.signal, cleanup }
}
