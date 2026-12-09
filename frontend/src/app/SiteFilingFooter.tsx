import { Fragment } from 'react'
import { getSiteFilings } from '@/shared/siteFilings'
import '@/shared/site-filings.css'

// Administration has no map attribution control, so retain `.cn` filing links here.
export function SiteFilingFooter({ hostname }: { hostname?: string }) {
    const filings = getSiteFilings(hostname)
    if (filings.length === 0) return null
    return (
        <footer className="site-filings-footer">
            {filings.map(({ label, href, icon }, index) => (
                <Fragment key={href}>
                    {index > 0 && ' · '}
                    <a
                        className="site-filing-link"
                        href={href}
                        target="_blank"
                        rel="noopener noreferrer"
                    >
                        {icon && <img src={icon} width={11} height={12} alt="" />}
                        {label}
                    </a>
                </Fragment>
            ))}
        </footer>
    )
}
