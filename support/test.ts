import { test as base, expect, Locator, Page } from '@playwright/test';
import { asAdmin, asOfficer, createCustomer, Customer, Session } from './api';
import { BASE_URL } from './config';
import { installFakeCheckout } from './fake-checkout';

type Fixtures = {
  /** A brand-new customer, so tests never share data. */
  customer: Customer;
  /** Opens a browser window that is already logged in as this person. */
  openAs: (session: Session) => Promise<Page>;
  customerPage: Page;
  officerPage: Page;
  adminPage: Page;
};

export const test = base.extend<Fixtures>({
  customer: async ({}, use) => use(await createCustomer()),

  openAs: async ({ browser }, use) => {
    const open: Page[] = [];
    const crashes: string[] = [];
    await use(async ({ token, user }) => {
      const context = await browser.newContext({
        storageState: {
          cookies: [],
          origins: [
            {
              origin: BASE_URL,
              localStorage: [
                { name: 'renewease_token', value: token },
                { name: 'renewease_user', value: JSON.stringify(user) },
              ],
            },
          ],
        },
      });
      const page = await context.newPage();
      page.on('pageerror', (error) => crashes.push(error.message));
      await installFakeCheckout(page);
      open.push(page);
      return page;
    });
    for (const page of open) await page.context().close();
    expect(crashes, 'JavaScript errors on the page').toEqual([]);
  },

  customerPage: async ({ openAs, customer }, use) => use(await openAs(customer)),
  officerPage: async ({ openAs }, use) => use(await openAs(await asOfficer())),
  adminPage: async ({ openAs }, use) => use(await openAs(await asAdmin())),
});

export { expect };

/** The status label next to the page title, for example PAID or OVERDUE. */
export const status = (page: Page): Locator => page.locator('h1 + span');

/** A number card: finds the box by its label, for example "Already Paid" or "Collection Rate". */
export const card = (page: Page, label: string): Locator =>
  page.getByRole('main').getByRole('paragraph').filter({ hasText: new RegExp(`^${label}$`) }).locator('xpath=..');
