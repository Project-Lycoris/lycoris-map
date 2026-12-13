import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useUi } from '@/shared/i18n/ui'
import { isManagedMarkerImage, managedImageVariantUrl } from './model'
import './place-photo.css'

const RETRY_DELAY_MS = 1500

type Props = {
    src: string
    className: string
    loading?: 'eager' | 'lazy'
    variant?: 'thumb' | 'detail'
    alt?: string | undefined
}

export function PlacePhoto(props: Props) {
    // A new URL gets its own load lifecycle, including after a failed image.
    return <Photo key={`${props.src}:${props.variant ?? 'detail'}`} {...props} />
}

function Photo({ src, className, loading = 'eager', variant = 'detail', alt }: Props) {
    const ui = useUi()
    const image = useRef<HTMLImageElement>(null)
    const [phase, setPhase] = useState<'loading' | 'retrying' | 'loaded' | 'failed'>('loading')
    const [original, setOriginal] = useState(false)
    const [autoRetried, setAutoRetried] = useState(false)
    const [attempt, setAttempt] = useState(0)
    const managed = isManagedMarkerImage(src)
    const url = managed && !original ? managedImageVariantUrl(src, variant) : src

    function failed() {
        if (managed && !original) {
            setOriginal(true)
        } else if (!autoRetried) {
            setAutoRetried(true)
            setPhase('retrying')
        } else {
            setPhase('failed')
        }
    }

    function retry() {
        setOriginal(false)
        setAutoRetried(false)
        setAttempt((count) => count + 1)
        setPhase('loading')
    }

    useEffect(() => {
        if (phase !== 'retrying') return
        const timer = window.setTimeout(() => {
            setAttempt((count) => count + 1)
            setPhase('loading')
        }, RETRY_DELAY_MS)
        return () => window.clearTimeout(timer)
    }, [phase])

    useLayoutEffect(() => {
        if (phase !== 'loading') return
        const element = image.current
        // Cached images can finish before React attaches the load listener.
        if (element?.complete) {
            if (element.naturalWidth > 0) setPhase('loaded')
            else failed()
        }
    }, [url, attempt, phase])

    const decorative = !alt
    const visualState = phase === 'retrying' ? 'loading' : phase

    return (
        <div
            className={`${className} place-photo-frame`}
            data-state={visualState}
            aria-hidden={decorative && phase !== 'failed' ? 'true' : undefined}
        >
            <div className="place-photo-content">
                {phase === 'failed' ? (
                    <div className="place-photo-fallback" role="status">
                        <span className="place-photo-fallback-text">
                            {ui.text('Photo unavailable')}
                        </span>
                        <button type="button" className="place-photo-retry" onClick={retry}>
                            {ui.text('Try again')}
                        </button>
                    </div>
                ) : phase === 'retrying' ? null : (
                    <img
                        ref={image}
                        key={`${url}:${attempt}`}
                        src={url}
                        alt={alt ?? ''}
                        loading={loading}
                        decoding="async"
                        onLoad={() => setPhase('loaded')}
                        onError={failed}
                    />
                )}
            </div>
        </div>
    )
}
