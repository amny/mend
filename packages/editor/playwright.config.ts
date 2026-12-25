import { fileURLToPath } from 'node:url'
import { defineConfig } from '@playwright/test'

// On macOS, Chrome is started through a script that keeps GoogleUpdater from blocking the exit.
const chromeScript = fileURLToPath(new URL('../../scripts/chrome-for-e2e.sh', import.meta.url))

export default defineConfig({
  testDir: 'e2e',
  timeout: 30_000,
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  reporter: 'list',
  use: {
    baseURL: 'http://localhost:5174/',
    // Chrome/Edge are the only targets (requirements 2). Uses the installed Chrome.
    channel: 'chrome',
    launchOptions: process.platform === 'darwin' ? { executablePath: chromeScript } : {},
    headless: true,
    // CI uploads the traces of failed tests.
    trace: process.env.CI ? 'retain-on-failure' : 'off',
  },
  webServer: {
    command: 'pnpm exec vite --config harness/vite.config.ts',
    url: 'http://localhost:5174/',
    reuseExistingServer: true,
  },
})
