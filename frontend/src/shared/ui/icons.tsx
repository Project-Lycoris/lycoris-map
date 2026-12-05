import type { SVGProps } from 'react'

type IconProps = SVGProps<SVGSVGElement> & { size?: number }

function SvgIcon({ size = 20, children, ...props }: IconProps) {
    return (
        <svg
            width={size}
            height={size}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            focusable="false"
            {...props}
        >
            {children}
        </svg>
    )
}

export function ClearIcon(props: IconProps) {
    return (
        <SvgIcon {...props}>
            <circle cx="12" cy="12" r="9" opacity="0.2" fill="currentColor" stroke="none" />
            <path d="M15 9l-6 6M9 9l6 6" />
        </SvgIcon>
    )
}

export function CloseIcon(props: IconProps) {
    return (
        <SvgIcon {...props}>
            <path d="M18 6 6 18M6 6l12 12" />
        </SvgIcon>
    )
}

export function BackIcon(props: IconProps) {
    return (
        <SvgIcon {...props}>
            <path d="M15 18l-6-6 6-6" />
        </SvgIcon>
    )
}

export function EyeIcon(props: IconProps) {
    return (
        <SvgIcon {...props}>
            <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
            <circle cx="12" cy="12" r="3" />
        </SvgIcon>
    )
}

export function EyeOffIcon(props: IconProps) {
    return (
        <SvgIcon {...props}>
            <path d="M9.88 9.88a3 3 0 1 0 4.24 4.24" />
            <path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c6.5 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68" />
            <path d="M6.61 6.61A13.53 13.53 0 0 0 2 12s3.5 7 10 7a9.74 9.74 0 0 0 5.39-1.61" />
            <line x1="2" y1="2" x2="22" y2="22" />
        </SvgIcon>
    )
}

export function GlobeIcon(props: IconProps) {
    return (
        <SvgIcon {...props}>
            <circle cx="12" cy="12" r="9" />
            <path d="M3 12h18" />
            <path d="M12 3a14 14 0 0 1 0 18 14 14 0 0 1 0-18Z" />
        </SvgIcon>
    )
}

export function ContrastIcon(props: IconProps) {
    return (
        <SvgIcon {...props}>
            <circle cx="12" cy="12" r="9" />
            <path d="M12 3v18a9 9 0 0 0 0-18Z" fill="currentColor" stroke="none" />
        </SvgIcon>
    )
}

export function ThemeIcon(props: IconProps) {
    return (
        <SvgIcon {...props}>
            <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z" />
        </SvgIcon>
    )
}

export function TextSizeIcon(props: IconProps) {
    return (
        <SvgIcon {...props}>
            <path d="M4 18 9 6l5 12" />
            <path d="M5.7 14h6.6" />
            <path d="M15 18l2.5-6L20 18" />
            <path d="M15.9 16h3.2" />
        </SvgIcon>
    )
}

export function CheckIcon(props: IconProps) {
    return (
        <SvgIcon {...props}>
            <path d="M20 6 9 17l-5-5" />
        </SvgIcon>
    )
}

export function CrosshairIcon(props: IconProps) {
    return (
        <SvgIcon {...props}>
            <circle cx="12" cy="12" r="7" />
            <line x1="12" y1="2" x2="12" y2="6" />
            <line x1="12" y1="18" x2="12" y2="22" />
            <line x1="2" y1="12" x2="6" y2="12" />
            <line x1="18" y1="12" x2="22" y2="12" />
            <circle cx="12" cy="12" r="2" fill="currentColor" stroke="none" />
        </SvgIcon>
    )
}

export function ExpandIcon(props: IconProps) {
    return (
        <SvgIcon {...props}>
            <polyline points="15 3 21 3 21 9" />
            <polyline points="9 21 3 21 3 15" />
            <line x1="21" y1="3" x2="14" y2="10" />
            <line x1="3" y1="21" x2="10" y2="14" />
        </SvgIcon>
    )
}

export function ClockIcon(props: IconProps) {
    return (
        <SvgIcon {...props}>
            <circle cx="12" cy="12" r="9" />
            <polyline points="12 7 12 12 15.5 14" />
        </SvgIcon>
    )
}

export function EditIcon(props: IconProps) {
    return (
        <SvgIcon {...props}>
            <path d="M12 20h9" />
            <path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z" />
        </SvgIcon>
    )
}

export function WheelchairIcon(props: IconProps) {
    return (
        <SvgIcon {...props}>
            <circle cx="12" cy="5.5" r="1.75" fill="currentColor" stroke="none" />
            <path d="M11 9h4l1 5h3" />
            <path d="M11 9v5h5" />
            <path d="M9.5 13a4.5 4.5 0 1 0 5.3 5.5" />
        </SvgIcon>
    )
}

export function NursingIcon(props: IconProps) {
    return (
        <SvgIcon {...props}>
            <circle cx="12" cy="8" r="3" />
            <path d="M6.5 18.5c0-3.2 2.5-5.5 5.5-5.5s5.5 2.3 5.5 5.5" />
            <path d="M12 15.5v3" />
            <path d="M10.5 17h3" />
        </SvgIcon>
    )
}

export function MedicalCrossIcon(props: IconProps) {
    return (
        <SvgIcon {...props}>
            <rect x="4" y="4" width="16" height="16" rx="4" />
            <path d="M12 8v8M8 12h8" />
        </SvgIcon>
    )
}

export function PlusIcon(props: IconProps) {
    return (
        <SvgIcon {...props}>
            <path d="M12 5v14M5 12h14" />
        </SvgIcon>
    )
}

export function MinusIcon(props: IconProps) {
    return (
        <SvgIcon {...props}>
            <path d="M5 12h14" />
        </SvgIcon>
    )
}
