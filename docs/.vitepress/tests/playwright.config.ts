import { defineConfig } from '@playwright/test'
import { fileURLToPath } from 'node:url'

const baseURL = 'http://127.0.0.1:4187'

export default defineConfig({
  testDir: '.',
  outputDir: '../cache/consent-test-results',
  use: { baseURL },
  webServer: {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    command: 'npm run docs:preview -- --host 127.0.0.1 --port 4187',
    url: baseURL,
  },
})
