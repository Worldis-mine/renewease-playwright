import { defineConfig, devices } from '@playwright/test';
import { BASE_URL } from './support/config';

export default defineConfig({
  testDir: './tests',
  globalSetup: './support/global-setup.ts',
  // The overdue/lapse job checks every invoice in the database, so tests must run one at a time.
  workers: 1,
  fullyParallel: false,
  retries: 0,
  forbidOnly: !!process.env.CI,
  timeout: 45_000,
  expect: { timeout: 10_000 },
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: BASE_URL,
    timezoneId: 'Asia/Kolkata',
    locale: 'en-IN',
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  projects: [
    {
      name: 'chrome',
      // Uses the Google Chrome already installed on the machine.
      use: { ...devices['Desktop Chrome'], channel: 'chrome', viewport: { width: 1440, height: 900 } },
    },
  ],
});
