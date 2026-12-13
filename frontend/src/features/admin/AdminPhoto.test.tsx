import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { AdminPhoto } from './AdminPhoto'

afterEach(() => {
    cleanup()
})

describe('AdminPhoto', () => {
    it('falls back from variant to original and resets fallback when src changes', () => {
        const { container, rerender } = render(
            <AdminPhoto
                src="/uploads/markers/photo-a.jpg"
                variant="thumb"
                alt="Photo A"
                className="thumb"
                loading="lazy"
            />,
        )

        const firstImg = container.querySelector('img')!
        expect(firstImg.getAttribute('src')).toBe('/uploads/markers/photo-a.jpg?variant=thumb')

        fireEvent.error(firstImg)
        expect(container.querySelector('img')!.getAttribute('src')).toBe(
            '/uploads/markers/photo-a.jpg',
        )

        // Switching to another photo must reset fallback state and try the new variant first.
        rerender(
            <AdminPhoto
                src="/uploads/markers/photo-b.jpg"
                variant="thumb"
                alt="Photo B"
                className="thumb"
                loading="lazy"
            />,
        )

        const secondImg = container.querySelector('img')!
        expect(secondImg.getAttribute('src')).toBe('/uploads/markers/photo-b.jpg?variant=thumb')

        fireEvent.error(secondImg)
        expect(container.querySelector('img')!.getAttribute('src')).toBe(
            '/uploads/markers/photo-b.jpg',
        )
    })

    it('keeps non-managed URLs as-is without looping on error', () => {
        const { container } = render(
            <AdminPhoto
                src="/uploads/markers/legacy-no-ext"
                variant="detail"
                alt="Legacy"
                className="detail"
            />,
        )

        const img = container.querySelector('img')!
        expect(img.getAttribute('src')).toBe('/uploads/markers/legacy-no-ext')
        fireEvent.error(img)
        expect(container.querySelector('img')!.getAttribute('src')).toBe(
            '/uploads/markers/legacy-no-ext',
        )
    })
})
