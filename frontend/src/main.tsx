import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from '@/app/App'
import { stripGeoRedirectParam } from '@/shared/geoQuery'
import '@/styles/global.css'

stripGeoRedirectParam()

const container = document.getElementById('root')
if (!container) throw new Error('#root element is missing')

createRoot(container).render(
    <StrictMode>
        <App />
    </StrictMode>,
)
