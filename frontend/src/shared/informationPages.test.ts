import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const pages = ['privacy', 'support', 'community']
function readPage(slug: string) {
    const html = readFileSync(`${slug}/index.html`, 'utf8')
    return new DOMParser().parseFromString(html, 'text/html')
}

describe('public app information', () => {
    it.each(pages)('serves %s as a standalone document with working navigation', (slug) => {
        const doc = readPage(slug)
        expect(doc.querySelector('main h1')?.textContent).toContain('夏水仙')
        expect(doc.body.textContent).not.toMatch(/待确认|尚未生效|供核对的草稿/)
        expect(doc.querySelector('[aria-current="page"]')?.getAttribute('href')).toBe(`/${slug}/`)
        for (const page of pages) {
            expect(doc.querySelector(`header a[href="/${page}/"]`)).not.toBeNull()
        }
        for (const link of doc.querySelectorAll('a[href*="#"]')) {
            const target = new URL(link.getAttribute('href')!, `https://lycoris-map.cn/${slug}/`)
            const destination = readPage(target.pathname.split('/')[1]!)
            expect(destination.getElementById(target.hash.slice(1))).not.toBeNull()
        }
    })

    it('gives visitors the same contact on the support and privacy pages', () => {
        const contact = (slug: string) =>
            readPage(slug).querySelector('a[href^="mailto:"]')?.getAttribute('href')
        expect(contact('support')).toMatch(/^mailto:.+@.+/)
        expect(contact('privacy')).toBe(contact('support'))
    })

    it('discloses the primary and fallback mail providers and limits the data sent', () => {
        const services = readPage('privacy').querySelector('#services + dl')
        const text = services?.textContent?.replace(/\s+/g, '')
        expect(text).toMatch(/优先使用腾讯云邮件推送.*备用服务Gmail/)
        expect(text).toContain('邮箱地址和验证码邮件内容')
        expect(text).toContain('不会提供你的夏水仙账号密码')
    })
})
