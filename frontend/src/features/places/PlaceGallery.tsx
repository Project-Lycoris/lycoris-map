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
        <div className="place-gallery">
            <div className="place-gallery-stage">
                <PlacePhoto
                    key={`${place.id}:${photos[index]}`}
                    className={mobile ? 'mobile-photo' : 'place-photo'}
                    src={photos[index]!}
                    alt={photoAlt}
                />
                <DesignButton
                    className="place-photo-expand"
                    aria-label={ui.text('View full-size photo')}
                    onClick={() => setLightboxOpen(true)}
                >
                    <ExpandIcon size={18} />
                </DesignButton>
            </div>
            {photos.length > 1 && (
                <div className="place-gallery-controls" aria-label={ui.text('Photos')}>
                    <DesignButton
                        aria-label={ui.text('Previous photo')}
                        disabled={index === 0}
                        onClick={() => setSelected(index - 1)}
                    >
                        ‹
                    </DesignButton>
                    <span aria-live="polite">
                        {index + 1} / {photos.length}
                    </span>
                    <DesignButton
                        aria-label={ui.text('Next photo')}
                        disabled={index === photos.length - 1}
                        onClick={() => setSelected(index + 1)}
                    >
                        ›
                    </DesignButton>
                </div>
            )}
            <Dialog.Root open={lightboxOpen} onOpenChange={setLightboxOpen}>
                <Dialog.Portal>
                    <Dialog.Overlay className="photo-lightbox-overlay" />
                    <Dialog.Content
                        className="photo-lightbox-dialog"
                        lang={ui.language}
                        aria-describedby={undefined}
                        onEscapeKeyDown={(event) => event.stopPropagation()}
                    >
                        <Dialog.Title className="sr-only">
                            {ui.text('Full-size photo')}: {photoAlt}
                        </Dialog.Title>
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
                                    disabled={index === 0}
                                    onClick={() => setSelected(index - 1)}
                                >
                                    ‹
                                </DesignButton>
                                <span aria-live="polite">
                                    {index + 1} / {photos.length}
                                </span>
                                <DesignButton
                                    aria-label={ui.text('Next photo')}
                                    disabled={index === photos.length - 1}
                                    onClick={() => setSelected(index + 1)}
                                >
                                    ›
                                </DesignButton>
                            </div>
                        )}
                    </Dialog.Content>
                </Dialog.Portal>
            </Dialog.Root>
        </div>
    )
}
