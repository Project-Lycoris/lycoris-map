;(() => {
    try {
        const raw = window.localStorage.getItem('lycoris.map-preferences')
        if (!raw) return
        const prefs = JSON.parse(raw)
        if (!prefs || typeof prefs !== 'object') return
        const root = document.documentElement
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
