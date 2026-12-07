import { useState } from 'react'
import { Dialog } from 'radix-ui'
import type { Marker } from '@/shared/api/markers'
import { DesignButton } from '@/shared/ui/design-primitives'
import { CloseIcon, ExpandIcon } from '@/shared/ui/icons'
import { useUi } from '@/shared/i18n/ui'
import { publicImageUrl } from './model'
import { PlacePhoto } from './PlacePhoto'

export function PlaceGallery({ place, mobile }: { place: Marker; mobile: boolean }) {
    const ui = useUi()
    const [selected, setSelected] = useState(0)
    const [lightboxOpen, setLightboxOpen] = useState(false)
    const photos = (
        place.photos?.length
            ? place.photos.map((photo) => photo.url)
            : place.markImage
              ? [place.markImage]
              : []
    ).flatMap((url) => {
        const safe = publicImageUrl(url)
        return safe ? [safe] : []
    })
    if (!photos.length) return null
    const index = Math.min(selected, photos.length - 1)
    const photoAlt =
        photos.length > 1
            ? ui.text('Photo of {title} ({index} of {total})', {
                  title: place.title,
                  index: index + 1,
                  total: photos.length,
              })
            : ui.text('Photo of {title}', { title: place.title })
    return (
        <Dialog.Root open={lightboxOpen} onOpenChange={setLightboxOpen}>
            <div className="place-gallery">
                <div className="place-gallery-stage">
                    <PlacePhoto
                        key={`${place.id}:${photos[index]}`}
                        className={mobile ? 'mobile-photo' : 'place-photo'}
                        src={photos[index]!}
                        alt={photoAlt}
                    />
                    <Dialog.Trigger asChild>
                        <DesignButton
                            className="place-photo-expand"
                            aria-label={ui.text('View full-size photo')}
                        >
                            <ExpandIcon size={18} />
                        </DesignButton>
                    </Dialog.Trigger>
                </div>
                {photos.length > 1 && (
                    <div
                        className="place-gallery-controls"
                        role="group"
                        aria-label={ui.text('Photos')}
                    >
                        <DesignButton
                            aria-label={ui.text('Previous photo')}
                            available={index > 0}
                            onClick={() => {
                                if (index > 0) setSelected(index - 1)
                            }}
                        >
                            ‹
                        </DesignButton>
                        <span aria-live="polite">
                            {index + 1} / {photos.length}
                        </span>
                        <DesignButton
                            aria-label={ui.text('Next photo')}
                            available={index < photos.length - 1}
                            onClick={() => {
                                if (index < photos.length - 1) setSelected(index + 1)
                            }}
                        >
                            ›
                        </DesignButton>
                    </div>
                )}
            </div>
            <Dialog.Portal>
                <Dialog.Overlay className="photo-lightbox-overlay" />
                <Dialog.Content
                    className="photo-lightbox-dialog"
                    lang={ui.language}
                    aria-describedby={undefined}
                    onOpenAutoFocus={(event) => {
                        event.preventDefault()
                        const content = event.currentTarget as HTMLElement
                        content
                            .querySelector<HTMLElement>('.photo-lightbox-close')
                            ?.focus({ preventScroll: true })
                    }}
                    onKeyDown={(event) => {
                        if (photos.length <= 1) return
                        if (event.key === 'ArrowLeft' && index > 0) {
                            event.preventDefault()
                            setSelected(index - 1)
                        } else if (event.key === 'ArrowRight' && index < photos.length - 1) {
                            event.preventDefault()
                            setSelected(index + 1)
                        }
                    }}
                    onEscapeKeyDown={(event) => event.stopPropagation()}
                >
                    <Dialog.Title className="sr-only">{ui.text('Full-size photo')}</Dialog.Title>
                    <Dialog.Close asChild>
                        <DesignButton
                            className="photo-lightbox-close"
                            aria-label={ui.text('Close full-size photo')}
                        >
                            <CloseIcon size={24} />
                        </DesignButton>
                    </Dialog.Close>
                    <img className="photo-lightbox-image" src={photos[index]!} alt={photoAlt} />
                    {photos.length > 1 && (
                        <div className="photo-lightbox-controls">
                            <DesignButton
                                aria-label={ui.text('Previous photo')}
                                available={index > 0}
                                onClick={() => {
                                    if (index > 0) setSelected(index - 1)
                                }}
                            >
                                ‹
                            </DesignButton>
                            <span aria-live="polite">
                                {index + 1} / {photos.length}
                            </span>
                            <DesignButton
                                aria-label={ui.text('Next photo')}
                                available={index < photos.length - 1}
                                onClick={() => {
                                    if (index < photos.length - 1) setSelected(index + 1)
                                }}
                            >
                                ›
                            </DesignButton>
                        </div>
                    )}
                </Dialog.Content>
            </Dialog.Portal>
        </Dialog.Root>
    )
}
