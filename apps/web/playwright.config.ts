import { fileURLToPath } from 'node:url'
import { defineConfig } from '@playwright/test'

// On macOS, Chrome is started through a script that keeps GoogleUpdater from blocking the exit.
const chromeScript = fileURLToPath(new URL('../../scripts/chrome-for-e2e.sh', import.meta.url))

const PORT = 5176

export default defineConfig({
  testDir: 'e2e',
  timeout: 30_000,
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  reporter: 'list',
  use: {
    baseURL: `http://localhost:${PORT}/`,
    // Chrome/Edge are the only targets (requirements 2). Uses the installed Chrome.
    channel: 'chrome',
    launchOptions: process.platform === 'darwin' ? { executablePath: chromeScript } : {},
    headless: true,
    // CI uploads the traces of failed tests.
    trace: process.env.CI ? 'retain-on-failure' : 'off',
  },
  webServer: {
    // The test hooks (window.__mendTestHooks, AC-08) are compiled in only with this flag.
    command: `pnpm exec vite --port ${PORT} --strictPort`,
    env: { VITE_MEND_TEST_HOOKS: '1' },
    url: `http://localhost:${PORT}/`,
    // A server started without the flag would lack the hooks, so never reuse one.
    reuseExistingServer: false,
  },
})
