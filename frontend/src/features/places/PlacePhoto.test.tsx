import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { PlacePhoto } from './PlacePhoto'

afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
})

it('keeps the photo slot while loading, then reveals the image', () => {
    const { container } = render(
        <PlacePhoto src="/uploads/markers/one.jpg" className="place-photo" loading="lazy" />,
    )
    expect(container.firstChild).toHaveAttribute('data-state', 'loading')
    const image = container.querySelector('img')!
    expect(image).toHaveAttribute('loading', 'lazy')
    fireEvent.load(image)
    expect(container.firstChild).toHaveAttribute('data-state', 'loaded')
})

it('falls back to original, retries once automatically, and offers manual retry instead of vanishing', () => {
    vi.useFakeTimers()
    const { container, rerender } = render(
        <PlacePhoto src="/uploads/markers/one.jpg" className="place-photo" />,
    )
    // 1. Variant failure falls back to the unresized original immediately.
    fireEvent.error(container.querySelector('img')!)
    expect(container.querySelector('img')).toHaveAttribute('src', '/uploads/markers/one.jpg')

    // 2. Original failure schedules one automatic delayed retry while keeping the loading shimmer.
    fireEvent.error(container.querySelector('img')!)
    expect(container.firstChild).toHaveAttribute('data-state', 'loading')
    expect(container.querySelector('img')).toBeNull()

    act(() => {
        vi.advanceTimersByTime(1500)
    })
    expect(container.querySelector('img')).toHaveAttribute('src', '/uploads/markers/one.jpg')

    // 3. Persistent failure shows a visible retryable fallback instead of collapsing to empty DOM.
    fireEvent.error(container.querySelector('img')!)
    expect(container.firstChild).toHaveAttribute('data-state', 'failed')
    expect(container.firstChild).not.toHaveAttribute('aria-hidden', 'true')
    expect(screen.getByText('Photo unavailable')).toBeInTheDocument()

    // 4. Manual retry restarts from the rendition URL and succeeds.
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(container.firstChild).toHaveAttribute('data-state', 'loading')
    expect(container.querySelector('img')).toHaveAttribute(
        'src',
        '/uploads/markers/one.jpg?variant=detail',
    )
    fireEvent.load(container.querySelector('img')!)
    expect(container.firstChild).toHaveAttribute('data-state', 'loaded')

    // 5. Switching to a different URL starts a fresh loading lifecycle.
    rerender(<PlacePhoto src="/uploads/markers/two.jpg" className="place-photo" />)
    expect(container.firstChild).toHaveAttribute('data-state', 'loading')
    fireEvent.load(container.querySelector('img')!)
    expect(container.firstChild).toHaveAttribute('data-state', 'loaded')
})

it('does not reuse the loaded state or a late event from a previous URL', () => {
    const { container, rerender } = render(
        <PlacePhoto src="/uploads/markers/one.jpg" className="mobile-photo" />,
    )
    const previous = container.querySelector('img')!
    fireEvent.load(previous)
    rerender(<PlacePhoto src="/uploads/markers/two.jpg" className="mobile-photo" />)
    fireEvent.error(previous)
    expect(container.firstChild).toHaveAttribute('data-state', 'loading')
    fireEvent.load(container.querySelector('img')!)
    expect(container.firstChild).toHaveAttribute('data-state', 'loaded')
})

it('reveals a cached image even when its load event preceded mounting', () => {
    vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockReturnValue(true)
    vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(280)
    const { container } = render(
        <PlacePhoto src="/uploads/markers/cached.jpg" className="place-photo" />,
    )
    expect(container.firstChild).toHaveAttribute('data-state', 'loaded')
})

it('uses a compact rendition for nearby and a larger rendition for details without rewriting external images', () => {
    const { container, rerender } = render(
        <PlacePhoto src="/uploads/markers/one.jpg" className="place-photo" variant="thumb" />,
    )
    expect(container.querySelector('img')).toHaveAttribute(
        'src',
        '/uploads/markers/one.jpg?variant=thumb',
    )
    rerender(<PlacePhoto src="/uploads/markers/one.jpg" className="place-photo" />)
    expect(container.querySelector('img')).toHaveAttribute(
        'src',
        '/uploads/markers/one.jpg?variant=detail',
    )
    rerender(<PlacePhoto src="https://example.com/image.jpg" className="place-photo" />)
    expect(container.querySelector('img')).toHaveAttribute('src', 'https://example.com/image.jpg')
})
