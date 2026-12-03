import { defineConfig, devices } from '@playwright/test'

export default defineConfig({
  testDir: './tests/browser',
  use: { ...devices['Desktop Chrome'], baseURL: 'http://127.0.0.1:5173' },
  webServer: {
    command: 'pnpm dev',
    env: { CI: '1' },
    url: 'http://127.0.0.1:5173/healthz',
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
  },
})
