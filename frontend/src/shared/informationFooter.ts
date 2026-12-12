import { getSiteFilings } from './siteFilings'

const footer = document.querySelector('[data-site-filings]')
if (footer) {
    for (const filing of getSiteFilings()) {
        const link = document.createElement('a')
        link.href = filing.href
        if (filing.icon) {
            const image = document.createElement('img')
            image.src = filing.icon
            image.width = 14
            image.height = 15
            image.alt = ''
            link.append(image)
        }
        link.append(filing.label)
        footer.append(link)
    }
}
