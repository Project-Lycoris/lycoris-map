import { useState } from 'react'
import { managedImageVariantUrl } from '@/features/places/model'

type Props = {
    src: string
    variant: 'thumb' | 'detail'
    alt: string
    className: string
    loading?: 'eager' | 'lazy'
}

export function AdminPhoto(props: Props) {
    // Remount on src/variant change so fallback state never leaks onto a newly rendered photo.
    return <AdminPhotoImage key={`${props.src}:${props.variant}`} {...props} />
}

function AdminPhotoImage({ src, variant, alt, className, loading }: Props) {
    const variantSrc = managedImageVariantUrl(src, variant)
    const [useOriginal, setUseOriginal] = useState(false)
    const currentSrc = useOriginal ? src : variantSrc

    return (
        <img
            className={className}
            src={currentSrc}
            alt={alt}
            loading={loading}
            onError={() => {
                if (!useOriginal && variantSrc !== src) {
                    setUseOriginal(true)
                }
            }}
        />
    )
}
