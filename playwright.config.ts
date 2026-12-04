import { defineConfig, devices } from '@playwright/test'

const releaseUrl = process.env.CONTOUR_STUDIO_URL

export default defineConfig({
  testDir: './tests/browser',
  workers: 2,
  use: {
    ...devices['Desktop Chrome'],
    baseURL: releaseUrl ?? 'http://127.0.0.1:5173',
    extraHTTPHeaders:
      releaseUrl && new URL(releaseUrl).hostname.endsWith('.ngrok-free.dev')
        ? { 'ngrok-skip-browser-warning': '1' }
        : undefined,
  },
  webServer: releaseUrl
    ? undefined
    : {
        command: 'pnpm dev',
        env: { CI: '1' },
        url: 'http://127.0.0.1:5173/healthz',
        reuseExistingServer: !process.env.CI,
        timeout: 30_000,
      },
})
