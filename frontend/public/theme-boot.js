;(() => {
    try {
        const root = document.documentElement
        const host = window.location.hostname.toLowerCase().replace(/\.$/, '')
        const params = new URLSearchParams(window.location.search)
        const queryLang = params.get('lang')
        let storedLang = null
        try {
            storedLang = window.localStorage.getItem('lycoris.language')
        } catch {
            /* Storage may be blocked; still apply domain/query lang. */
        }
        const initialLang =
            queryLang === 'en' || queryLang === 'zh'
                ? queryLang
                : storedLang === 'en' || storedLang === 'zh'
                  ? storedLang
                  : host === 'lycoris-map.com' || host === 'www.lycoris-map.com'
                    ? 'en'
                    : host === 'lycoris-map.cn' || host === 'www.lycoris-map.cn'
                      ? 'zh'
                      : null
        if (initialLang) {
            root.lang = initialLang === 'en' ? 'en' : 'zh-CN'
        }

        const raw = window.localStorage.getItem('lycoris.map-preferences')
        if (!raw) return
        const prefs = JSON.parse(raw)
        if (!prefs || typeof prefs !== 'object') return
        if (prefs.theme === 'light' || prefs.theme === 'dark') {
            root.setAttribute('data-theme', prefs.theme)
        }
        if (prefs.highContrast === true) {
            root.setAttribute('data-contrast', 'high')
        } else if (prefs.highContrast === false) {
            root.setAttribute('data-contrast', 'standard')
        }
        if (prefs.textScale === 'large') {
            root.setAttribute('data-text-scale', 'large')
        }
    } catch {
        /* Ignore storage errors before app mount. */
    }
})()
