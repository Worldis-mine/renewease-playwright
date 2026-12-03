import { Locator, Page } from '@playwright/test';
import { approvePayment, asOfficer, call, createCustomer, createPolicy, Customer, getInvoice, pay, runDailyCheck } from '../support/api';
import { daysFromToday } from '../support/dates';
import { query } from '../support/db';
import { expect, test } from '../support/test';

/** Rows of the table, without the heading. A "Loading..." or "nothing found" row has no second cell. */
const rows = (page: Page) => page.locator('tbody tr').filter({ has: page.locator('td:nth-child(2)') });
const next = (page: Page) => page.getByRole('button', { name: 'Next', exact: true });
const previous = (page: Page) => page.getByRole('button', { name: 'Previous', exact: true });

/** Goes forward to page 2 and back, and checks that no record is missing or shown twice. */
async function checkTwoPages(page: Page, pageSize: number, total: number) {
  await expect(page.getByText(`Showing page 1 of 2 (${total} total records)`)).toBeVisible();
  await expect(rows(page)).toHaveCount(pageSize);
  await expect(previous(page)).toBeDisabled();
  const first = await rows(page).allInnerTexts();

  await next(page).click();
  await expect(page.getByText(`Showing page 2 of 2 (${total} total records)`)).toBeVisible();
  await expect(rows(page)).toHaveCount(total - pageSize);
  await expect(next(page)).toBeDisabled();
  const second = await rows(page).allInnerTexts();
  expect(new Set([...first, ...second]).size).toBe(total);

  await previous(page).click();
  await expect(rows(page)).toHaveCount(pageSize);
  expect(await rows(page).allInnerTexts()).toEqual(first);
}

/** Sixteen payments of ₹1 on one invoice. */
async function sixteenPayments(customer: Customer, approve: boolean) {
  const { invoiceId } = await createPolicy(customer);
  for (let i = 0; i < 16; i++) {
    const paymentId = await pay(customer, invoiceId, 1);
    if (approve) await approvePayment(paymentId);
  }
}

test.describe('Next and previous page', () => {
  test('policies and invoices, 10 per page', async ({ customer, customerPage: page }) => {
    for (let i = 0; i < 11; i++) await createPolicy(customer, i);
    for (const path of ['/policies', '/invoices']) {
      await page.goto(path);
      await checkTwoPages(page, 10, 11);
    }
  });

  test('payments, 15 per page', async ({ customer, customerPage: page }) => {
    await sixteenPayments(customer, false);
    await page.goto('/payments');
    await checkTwoPages(page, 15, 16);
  });

  test('receipts, 15 per page', async ({ customer, customerPage: page }) => {
    await sixteenPayments(customer, true);
    await page.goto('/receipts');
    await checkTwoPages(page, 15, 16);
  });

  test('users, 15 per page', async ({ customer, officerPage: page }) => {
    await query(
      `INSERT INTO users (username, email, password_hash, full_name, role, role_id, account_status, created_at)
       SELECT username || '-' || n, n || '-' || email, password_hash, full_name || ' ' || n, role, role_id, account_status, now() - n * interval '1 minute'
       FROM users, generate_series(1, 15) n WHERE id = $1`,
      [customer.id]
    );
    await page.goto('/customers');
    await page.getByPlaceholder('Search by name, username, or email...').fill(customer.username);
    await checkTwoPages(page, 15, 16);
  });

  test('reminders and the email log, 20 per page', async ({ customer, customerPage, officerPage }) => {
    const { id } = await createPolicy(customer);
    await query(
      `INSERT INTO renewal_reminders (policy_id, customer_id, reminder_type, renewal_date, status, email_recipient, sent_at, created_at)
       SELECT $1, $2, 'DAY_7', current_date + n, 'SENT', $3, now(), now() - n * interval '1 minute' FROM generate_series(1, 21) n`,
      [id, customer.id, customer.email]
    );
    await customerPage.goto('/reminders');
    await checkTwoPages(customerPage, 20, 21);

    // The invoice email is already in the log, so 20 more make 21
    await query(
      `INSERT INTO notification_logs (dedup_key, recipient_email, subject, body, notification_type, reference_entity_type, reference_entity_id, status, created_at)
       SELECT 'paging:' || $1 || n, $1, 'Email number ' || n, 'text', 'RENEWAL_REMINDER', 'REMINDER', n, 'SENT', now() - n * interval '1 minute'
       FROM generate_series(1, 20) n`,
      [customer.email]
    );
    await officerPage.goto('/reminders');
    await officerPage.getByRole('button', { name: 'Email Notification Logs' }).click();
    await officerPage.getByPlaceholder('Search recipient email or subject...').fill(customer.email);
    await checkTwoPages(officerPage, 20, 21);
  });

  test('audit trail, 20 per page', async ({ customer, adminPage: page }) => {
    await sixteenPayments(customer, false);
    const [{ count }] = await query('SELECT count(*)::int AS count FROM audit_logs WHERE performed_by = $1', [customer.username]);
    expect(count).toBeGreaterThan(20);
    await page.goto('/audit-logs');
    await page.getByPlaceholder('Search actor, action, or payload...').fill(customer.username);
    const pageNumber = (n: number) => page.getByText(new RegExp(`^Showing page ${n} of`));
    await expect(rows(page)).toHaveCount(20);
    await expect(rows(page).first()).toContainText(customer.username);
    await expect(pageNumber(1)).toBeVisible();
    const first = await rows(page).allInnerTexts();
    await next(page).click();
    await expect(pageNumber(2)).toBeVisible();
    await expect(rows(page).first()).toContainText(customer.username);
    expect(await rows(page).allInnerTexts()).not.toEqual(first);
    await previous(page).click();
    await expect(pageNumber(1)).toBeVisible();
    await expect.poll(() => rows(page).allInnerTexts()).toEqual(first);
  });

  test('searching from page 2 goes back to page 1', async ({ customer, customerPage: page }) => {
    const policies = [];
    for (let i = 0; i < 11; i++) policies.push(await createPolicy(customer, i));
    await page.goto('/policies');
    await next(page).click();
    await expect(page.getByText(/^Showing page 2 of 2/)).toBeVisible();
    await page.getByPlaceholder('Search policy #, customer, email...').fill(policies[3].policyNumber);
    await expect(page.getByText('Showing page 1 of 1 (1 total records)')).toBeVisible();
    await expect(rows(page)).toContainText(policies[3].policyNumber);
  });
});

test.describe('List filters', () => {
  const select = (page: Page, firstOption: string): Locator =>
    page.getByRole('combobox').filter({ has: page.locator('option', { hasText: firstOption }) });

  test('policies by type and status', async ({ customer, customerPage: page }) => {
    const life = await createPolicy(customer, 0, 1);
    const pet = await createPolicy(customer, -31, 6);
    await runDailyCheck();
    await page.goto('/policies');
    await expect(rows(page)).toHaveCount(2);
    await select(page, 'All 7 Policy Types').selectOption('PET_INSURANCE');
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page)).toContainText(pet.policyNumber);
    await select(page, 'All Statuses').selectOption('PENDING_RENEWAL');
    await expect(page.locator('tbody')).toContainText(/no policies/i);
    await select(page, 'All 7 Policy Types').selectOption('');
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page)).toContainText(life.policyNumber);
  });

  test('invoices by status', async ({ customer, customerPage: page }) => {
    const due = await createPolicy(customer, 0);
    const overdue = await createPolicy(customer, -16);
    const paid = await createPolicy(customer, 1);
    const part = await createPolicy(customer, 2);
    await approvePayment(await pay(customer, paid.invoiceId, 10000));
    await approvePayment(await pay(customer, part.invoiceId, 1000));
    await runDailyCheck();
    await page.goto('/invoices');
    await expect(rows(page)).toHaveCount(4);
    for (const [status, policy] of Object.entries({ DUE: due, OVERDUE: overdue, PAID: paid, PARTIALLY_PAID: part })) {
      await select(page, 'All Invoice Statuses').selectOption(status);
      await expect(rows(page)).toHaveCount(1);
      await expect(rows(page)).toContainText(policy.policyNumber);
    }
    await select(page, 'All Invoice Statuses').selectOption('LAPSED');
    await expect(rows(page)).toHaveCount(0);
  });

  test('payments by gateway status, verification status and search', async ({ customer, officerPage: page }) => {
    const { invoiceId } = await createPolicy(customer);
    const { invoiceNumber } = await getInvoice(invoiceId);
    await pay(customer, invoiceId, 100); // waiting
    await approvePayment(await pay(customer, invoiceId, 200));
    await call('POST', `/payments/${await pay(customer, invoiceId, 300)}/reject`, await asOfficer(), { rejectionReason: 'No money' });
    const { orderId } = await call('POST', '/payments/razorpay/create-order', customer, { invoiceId, amount: 400 });
    await call('POST', '/payments/razorpay/fail', customer, { razorpayOrderId: orderId, failureReason: 'Card declined' });
    await call('POST', '/payments/razorpay/create-order', customer, { invoiceId, amount: 500 }); // not paid yet

    await page.goto('/payments');
    await page.getByPlaceholder(/^Search payment ref/).fill(invoiceNumber);
    await expect(rows(page)).toHaveCount(5);

    const gateway = select(page, 'All Gateway Statuses');
    const verification = select(page, 'All Verification Statuses');
    const expectAmounts = async (...amounts: number[]) => {
      await expect(rows(page)).toHaveCount(amounts.length);
      for (const amount of amounts) await expect(rows(page).filter({ hasText: `₹${amount}.00` })).toHaveCount(1);
    };
    await gateway.selectOption('SUCCESS');
    await expectAmounts(100, 200, 300);
    await verification.selectOption('VERIFIED');
    await expectAmounts(200);
    await verification.selectOption('REJECTED');
    await expectAmounts(300);
    await verification.selectOption('PENDING');
    await expectAmounts(100);
    await verification.selectOption('');
    await gateway.selectOption('FAILED');
    await expectAmounts(400);
    await gateway.selectOption('PENDING');
    await expectAmounts(500);
  });

  test('receipts by invoice and payment number, then cleared', async ({ customer, customerPage: page }) => {
    const a = await createPolicy(customer, 0);
    const b = await createPolicy(customer, 1);
    const paymentA = await pay(customer, a.invoiceId, 100);
    const paymentB = await pay(customer, b.invoiceId, 200);
    await approvePayment(paymentA);
    await approvePayment(paymentB);
    await page.goto('/receipts');
    await expect(rows(page)).toHaveCount(2);
    await page.getByPlaceholder('Filter by numeric Invoice ID...').fill(String(a.invoiceId));
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page)).toContainText('₹100.00');
    await page.getByRole('button', { name: 'Clear Filters' }).click();
    await expect(rows(page)).toHaveCount(2);
    await page.getByPlaceholder('Filter by numeric Payment ID...').fill(String(paymentB));
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page)).toContainText('₹200.00');
  });

  test('audit trail by entity, action and date, then cleared', async ({ customer, adminPage: page }) => {
    const { id, policyNumber } = await createPolicy(customer);
    await page.goto('/audit-logs');
    await page.getByPlaceholder('Search actor, action, or payload...').fill(policyNumber);
    await select(page, 'All Entities').selectOption('POLICY');
    await select(page, 'All Actions').selectOption('POLICY_CREATED');
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page)).toContainText(`POLICY #${id}`);

    await page.getByLabel('From date').fill(daysFromToday(0));
    await page.getByLabel('To date').fill(daysFromToday(0));
    await expect(rows(page)).toHaveCount(1);
    await page.getByLabel('From date').fill(daysFromToday(-2));
    await page.getByLabel('To date').fill(daysFromToday(-1));
    await expect(page.getByText('No audit records found.')).toBeVisible();

    await page.getByRole('button', { name: 'Clear Filters' }).click();
    await expect(rows(page)).not.toHaveCount(0);
    await expect(page.getByPlaceholder('Search actor, action, or payload...')).toHaveValue('');
    await expect(select(page, 'All Entities')).toHaveValue('');
    await expect(page.getByLabel('From date')).toHaveValue('');
  });

  test('reminders by window and status', async ({ customer, customerPage: page }) => {
    const { id } = await createPolicy(customer);
    await query(
      `INSERT INTO renewal_reminders (policy_id, customer_id, reminder_type, renewal_date, status, email_recipient)
       VALUES ($1, $2, 'DAY_30', current_date, 'SENT', $3), ($1, $2, 'DAY_7', current_date, 'FAILED', $3)`,
      [id, customer.id, customer.email]
    );
    await page.goto('/reminders');
    await expect(rows(page)).toHaveCount(2);
    await select(page, 'All Reminder Windows').selectOption('DAY_30');
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page)).toContainText('SENT');
    await select(page, 'All Reminder Windows').selectOption('');
    await select(page, 'All Delivery Statuses').selectOption('FAILED');
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page)).toContainText('DAY_7');
  });

  test('users by account status', async ({ customer, officerPage: page }) => {
    await page.goto('/customers');
    await page.getByPlaceholder('Search by name, username, or email...').fill(customer.username);
    await expect(rows(page)).toHaveCount(1);
    await select(page, 'All Account Statuses').selectOption('DISABLED');
    await expect(page.getByText('No records found.')).toBeVisible();
    await select(page, 'All Account Statuses').selectOption('ACTIVE');
    await expect(rows(page)).toHaveCount(1);
  });

  test('the server accepts every choice in every filter', async ({ customer, adminPage: page }) => {
    test.setTimeout(120_000);
    await createPolicy(customer);
    const check = async () => {
      await page.waitForLoadState('networkidle');
      for (const box of await page.getByRole('main').getByRole('combobox').all()) {
        const values = await box.locator('option').evaluateAll((options) => options.map((o) => (o as HTMLOptionElement).value));
        for (const value of [...values.filter(Boolean), '']) {
          const answer = page.waitForResponse((r) => r.url().includes('/api/v1/') && (!value || r.url().includes(`=${value}`)));
          await box.selectOption(value);
          expect((await answer).status(), `${page.url()} ${value}`).toBe(200);
        }
      }
    };
    for (const path of ['/policies', '/invoices', '/payments', '/customers', '/audit-logs', '/reminders']) {
      await page.goto(path);
      await check();
    }
    await page.getByRole('button', { name: 'Email Notification Logs' }).click();
    await check();
  });
});

test.describe('Customer "View" pop-up', () => {
  const popup = (page: Page) => page.locator('.fixed').filter({ hasText: 'Customer Details' });

  async function openPopup(page: Page, customer: Customer) {
    await page.goto('/customers');
    await page.getByPlaceholder('Search by name, username, or email...').fill(customer.username);
    await expect(rows(page)).toHaveCount(1);
    await rows(page).getByRole('button', { name: 'View' }).click();
  }

  test('officer and admin see the details and close it', async ({ customer, officerPage, adminPage }) => {
    for (const page of [officerPage, adminPage]) {
      await openPopup(page, customer);
      for (const text of [customer.fullName, customer.username, customer.email, 'ACTIVE']) {
        await expect(popup(page).getByText(text, { exact: true })).toBeVisible();
      }
      await popup(page).getByRole('button', { name: 'Close' }).click();
      await expect(popup(page)).toHaveCount(0);
    }
  });

  test('"Edit Customer" opens the form with the current values, and saves', async ({ customer, officerPage: page }) => {
    await openPopup(page, customer);
    await popup(page).getByRole('button', { name: 'Edit Customer' }).click();
    await expect(popup(page)).toHaveCount(0);
    const form = page.locator('form').filter({ has: page.getByRole('button', { name: /Save/ }) });
    await expect(form.locator('input').nth(0)).toHaveValue(customer.fullName);
    await expect(form.locator('input').nth(1)).toHaveValue(customer.email);
    await form.locator('input').nth(0).fill('Changed From Pop-up');
    await form.getByRole('button', { name: /Save/ }).click();
    await expect(rows(page)).toContainText('Changed From Pop-up');
  });

  test("editing refuses another customer's email", async ({ customer, officerPage: page }) => {
    const other = await createCustomer();
    await openPopup(page, customer);
    await popup(page).getByRole('button', { name: 'Edit Customer' }).click();
    const form = page.locator('form').filter({ has: page.getByRole('button', { name: /Save/ }) });
    await form.locator('input').nth(1).fill(other.email);
    await form.getByRole('button', { name: /Save/ }).click();
    await expect(page.getByText(`Email '${other.email}' is already registered.`)).toBeVisible();
  });
});
