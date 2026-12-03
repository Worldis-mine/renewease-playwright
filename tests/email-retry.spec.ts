import { Page } from '@playwright/test';
import { createCustomer, createPolicy, Customer } from '../support/api';
import { emailsTo, waitForEmail } from '../support/mail';
import { expect, test } from '../support/test';

// The app tries a failed email again, at most 3 times. In the test copy it waits 2 seconds, not 5 minutes.

const INVOICE = /Invoice Generated/;

async function openLog(page: Page, customer: Customer) {
  await page.goto('/reminders');
  await page.getByRole('button', { name: 'Email Notification Logs' }).click();
  await page.getByPlaceholder('Search recipient email or subject...').fill(customer.email);
  return page.getByRole('row').filter({ hasText: customer.email });
}

/** Status and number of retries in the log, for example "SENT 1". */
async function result(page: Page, customer: Customer) {
  const row = await openLog(page, customer);
  await expect(row).toHaveCount(1);
  const cells = await row.getByRole('cell').allInnerTexts();
  return `${cells[3]} ${cells[4]}`;
}

test.describe('Sending a failed email again', () => {
  test('an email that works at once is not retried', async ({ customer, officerPage }) => {
    await createPolicy(customer);
    await waitForEmail(customer.email, INVOICE);
    expect(await result(officerPage, customer)).toBe('SENT 0');
  });

  for (const refusals of [1, 3]) {
    test(`refused ${refusals} time(s): it arrives on retry ${refusals}, only once`, async ({ officerPage: page }) => {
      const customer = await createCustomer(`fail-${refusals}-`);
      const { policyNumber } = await createPolicy(customer); // the invoice is made even if the email fails
      const email = await waitForEmail(customer.email, INVOICE);
      expect(email.body).toContain(policyNumber);
      await expect.poll(() => result(page, customer)).toBe(`SENT ${refusals}`);
      await page.waitForTimeout(5000); // two more rounds
      expect(await emailsTo(customer.email)).toHaveLength(1);
    });
  }

  test('it gives up after 3 retries and staff can see why', async ({ officerPage: page }) => {
    const customer = await createCustomer('fail-99-');
    await createPolicy(customer);
    await expect.poll(() => result(page, customer), { timeout: 20_000 }).toBe('FAILED 3');
    await page.waitForTimeout(5000); // two more rounds
    expect(await result(page, customer)).toBe('FAILED 3');
    await expect(await openLog(page, customer)).toContainText(/Mailbox not available|Invalid Addresses/);
    expect(await emailsTo(customer.email)).toHaveLength(0);
  });
});
