import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

const gateway = 'http://127.0.0.1:' + (process.env.PORT ?? '4174')

export default defineConfig({
  root: 'apps/studio',
  plugins: [react(), tailwindcss()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    open: !process.env.CI,
    fs: {
      allow: [fileURLToPath(new URL('.', import.meta.url))],
      deny: [
        '.env',
        '.env.*',
        '*.{crt,pem}',
        '**/.git/**',
        '**/agent-docs/**',
        '**/.contour-operator/**',
        '**/*.sqlite*',
        '**/*.db*',
      ],
    },
    proxy: { '/api': gateway, '/healthz': gateway },
  },
})
