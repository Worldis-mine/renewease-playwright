import { execFileSync } from 'child_process';
import { createCustomer, createPolicy, request } from '../support/api';
import { daysFromToday } from '../support/dates';
import { emailsTo, waitForEmail } from '../support/mail';
import { expect, test } from '../support/test';

// The reminder job normally runs once a day and has no button. For this file only, a second copy of
// the backend is started that runs the job every 2 seconds on the same test database.
const compose = (...args: string[]) =>
  execFileSync('docker', ['compose', '-f', 'environment/docker-compose.yml', '--profile', 'reminders', ...args], {
    stdio: 'ignore',
  });

test.beforeAll(() => {
  test.setTimeout(120_000);
  compose('up', '-d', '--no-deps', '--wait', 'reminder-job');
});
test.afterAll(() => compose('rm', '-sf', 'reminder-job'));

// Customers also get an email for every new invoice, so only look at reminders
const REMINDER = /Renewal Reminder/;
const reminderEmails = async (address: string) => (await emailsTo(address)).filter((e) => REMINDER.test(e.subject));

const reminders = async (session: any) => (await request('GET', '/reminders?size=50', session)).data.content;

test.describe('Renewal reminders', () => {
  for (const [days, window] of [
    [30, 'DAY_30'],
    [15, 'DAY_15'],
    [7, 'DAY_7'],
  ] as const) {
    test(`${days} days before the renewal date an email is sent`, async ({ customer, customerPage, officerPage }) => {
      const { policyNumber } = await createPolicy(customer, days);
      const email = await waitForEmail(customer.email, REMINDER);
      expect(email.subject + email.body).toContain(policyNumber);

      for (const page of [customerPage, officerPage]) {
        await page.goto('/reminders');
        const row = page.getByRole('row').filter({ hasText: policyNumber });
        await expect(async () => {
          await page.reload();
          await expect(row).toContainText('SENT', { timeout: 2000 });
        }).toPass();
        await expect(row).toContainText(window);
      }
    });
  }

  test('the job runs many times but each reminder is sent once', async ({ customer }) => {
    await createPolicy(customer, 7);
    await waitForEmail(customer.email, REMINDER);
    await new Promise((resolve) => setTimeout(resolve, 6000)); // about three more runs
    expect(await reminderEmails(customer.email)).toHaveLength(1);
  });

  test('31 days before is too early', async ({ customer }) => {
    const early = await createCustomer();
    await createPolicy(early, 31);
    await createPolicy(customer, 30);
    await waitForEmail(customer.email, REMINDER);
    expect(await reminderEmails(early.email)).toHaveLength(0);
    expect(await reminders(early)).toHaveLength(0);
  });

  test("customer does not see other customers' reminders or the email log", async ({ customer, customerPage: page }) => {
    const other = await createCustomer();
    const { policyNumber } = await createPolicy(other, 7);
    await waitForEmail(other.email, REMINDER);
    await page.goto('/reminders');
    await expect(page.getByText('No renewal reminders recorded yet.')).toBeVisible();
    await expect(page.getByText(policyNumber)).toHaveCount(0);
    expect((await request('GET', '/notifications', customer)).status).toBe(403);
  });

  test('staff see the email log', async ({ officerPage: page, customer }) => {
    await createPolicy(customer, 7);
    await waitForEmail(customer.email, REMINDER);
    await page.goto('/reminders');
    await page.getByRole('button', { name: 'Email Notification Logs' }).click();
    await page.getByPlaceholder('Search recipient email or subject...').fill(customer.email);
    const row = page.getByRole('row').filter({ hasText: customer.email }).filter({ hasText: 'Renewal Reminder' });
    await expect(row).toContainText('SENT');
  });

  test('a reminder that fails is sent again and then shows SENT', async ({ openAs }) => {
    // The first email to a new customer is the invoice email, so 2 refusals hit the invoice or the reminder
    const customer = await createCustomer('fail-2-');
    const page = await openAs(customer);
    const { policyNumber } = await createPolicy(customer, 7);
    await waitForEmail(customer.email, REMINDER);
    await page.goto('/reminders');
    await expect(async () => {
      await page.reload();
      await expect(page.getByRole('row').filter({ hasText: policyNumber })).toContainText('SENT', { timeout: 2000 });
    }).toPass();
    expect(await reminderEmails(customer.email)).toHaveLength(1);
  });

  test('the date in the email is right', async ({ customer }) => {
    await createPolicy(customer, 15);
    const { body } = await waitForEmail(customer.email, REMINDER);
    expect(body).toContain(`Renewal Date: ${daysFromToday(15)}`);
    expect(body).toContain('in 15 days');
  });
});
