import { createRoot } from 'react-dom/client'
import '@fontsource-variable/space-grotesk'
import '@fontsource/ibm-plex-mono/latin-400.css'
import '@fontsource/ibm-plex-mono/latin-500.css'
import { Studio } from './studio.tsx'
import './studio.css'

const root = document.getElementById('root')
if (root) createRoot(root).render(<Studio />)
