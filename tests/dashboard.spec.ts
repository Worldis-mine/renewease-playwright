import { Page } from '@playwright/test';
import { approvePayment, createCustomer, createPolicy, getInvoice, pay, runDailyCheck } from '../support/api';
import { money } from '../support/dates';
import { card, expect, test } from '../support/test';

function toNumber(text: string): number {
  const digits = text.replace(/[^0-9.]/g, '');
  if (!digits) throw new Error(`No number in "${text}"`);
  return Number(digits);
}

/** The big number on a card, without its label and small text. */
const cardValue = async (page: Page, label: string) =>
  toNumber(await card(page, label).getByRole('paragraph').nth(1).innerText());

/** Reads "₹500.00 collected of ₹1,000.00 billed". */
async function collection(page: Page) {
  const text = await card(page, 'Collection Rate').getByText(/collected of/).innerText();
  const [collected, billed] = text.split('collected of').map(toNumber);
  return { collected, billed, rate: await card(page, 'Collection Rate').getByRole('paragraph').nth(1).innerText() };
}

/** One row of the "Renewals by Product" table: renewals, due this month, collected. */
async function productRow(page: Page, product: string) {
  const cells = page.getByRole('row', { name: new RegExp(`^${product}`) }).getByRole('cell');
  await expect(cells).toHaveCount(4);
  const [renewals, dueThisMonth, collected] = (await cells.allInnerTexts()).slice(1).map(toNumber);
  return { renewals, dueThisMonth, collected };
}

const LIFE = 'Life Insurance Policy';
const PET = 'Pet Insurance Policy';
const PET_ID = 6;

// The admin and officer dashboards add up every customer, so these tests compare before and after.
test.describe('Dashboard: admin', () => {
  test('collection rate goes up when a payment is verified', async ({ adminPage: page, customer }) => {
    const { invoiceId } = await createPolicy(customer);
    await page.goto('/admin/dashboard');
    const before = await collection(page);

    const paymentId = await pay(customer, invoiceId, 4000);
    await page.reload();
    expect((await collection(page)).collected, 'unverified money is not counted').toBe(before.collected);

    await approvePayment(paymentId);
    await page.reload();
    const after = await collection(page);
    expect(after.collected).toBe(before.collected + 4000);
    expect(after.billed).toBe(before.billed);
    expect(after.rate).toBe(`${((after.collected / after.billed) * 100).toFixed(1)}%`);
  });

  test('overdue amount includes the unpaid balance and the late fee', async ({ adminPage: page, customer }) => {
    await runDailyCheck();
    await page.goto('/admin/dashboard');
    const before = await cardValue(page, 'Overdue Amount');

    const { invoiceId } = await createPolicy(customer, -16);
    await runDailyCheck();
    await page.reload();
    expect(await cardValue(page, 'Overdue Amount')).toBe(before + 10200);

    await approvePayment(await pay(customer, invoiceId, 10200));
    await page.reload();
    expect(await cardValue(page, 'Overdue Amount')).toBe(before);
  });

  test('a policy counts as "due this month" only when its date is in this month', async ({ adminPage: page, customer }) => {
    await page.goto('/admin/dashboard');
    const before = await cardValue(page, 'Policies Due This Month');
    const productBefore = await productRow(page, PET);

    await createPolicy(customer, 0, PET_ID);
    await createPolicy(customer, 40, PET_ID); // always next month or later
    await page.reload();
    expect(await cardValue(page, 'Policies Due This Month')).toBe(before + 1);
    expect((await productRow(page, PET)).dueThisMonth).toBe(productBefore.dueThisMonth + 1);
  });

  test('a renewal is counted for its own product only after full payment', async ({ adminPage: page, customer }) => {
    const { invoiceId } = await createPolicy(customer, 0, PET_ID);
    await page.goto('/admin/dashboard');
    const petBefore = await productRow(page, PET);
    const lifeBefore = await productRow(page, LIFE);

    await approvePayment(await pay(customer, invoiceId, 4000));
    await page.reload();
    expect((await productRow(page, PET)).renewals, 'partly paid is not a renewal yet').toBe(petBefore.renewals);

    await approvePayment(await pay(customer, invoiceId, 6000));
    await page.reload();
    const petAfter = await productRow(page, PET);
    expect(petAfter.renewals).toBe(petBefore.renewals + 1);
    expect(petAfter.collected).toBe(petBefore.collected + 10000);
    expect(await productRow(page, LIFE)).toEqual(lifeBefore);
  });
});

test.describe('Dashboard: billing officer', () => {
  test('officer verifies a payment from the dashboard', async ({ officerPage: page, customer }) => {
    const { invoiceId } = await createPolicy(customer);
    await pay(customer, invoiceId, 10000);
    await page.goto('/officer/dashboard');
    const before = await collection(page);

    const row = page.getByRole('row').filter({ hasText: customer.fullName });
    await row.getByRole('button', { name: 'Verify' }).click();
    await expect(row.getByRole('button', { name: 'Verify' })).toHaveCount(0);

    await page.reload();
    expect((await collection(page)).collected).toBe(before.collected + 10000);
    expect((await getInvoice(invoiceId)).status).toBe('PAID');
  });

  test('officer rejects a payment from the dashboard', async ({ officerPage: page, customer, customerPage }) => {
    const { invoiceId } = await createPolicy(customer);
    await pay(customer, invoiceId, 10000);
    await page.goto('/officer/dashboard');
    const waiting = await cardValue(page, 'Verification Queue');
    const collected = (await collection(page)).collected;
    const row = page.getByRole('row').filter({ hasText: customer.fullName }).filter({ has: page.getByRole('button', { name: 'Reject' }) });
    const reason = page.getByPlaceholder(/^e.g., Duplicate transaction/);
    const confirm = page.getByRole('button', { name: 'Confirm Rejection' });

    // Cancel changes nothing
    await row.getByRole('button', { name: 'Reject' }).click();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(reason).toHaveCount(0);
    await expect(row).toHaveCount(1);

    // A reason is required
    await row.getByRole('button', { name: 'Reject' }).click();
    await confirm.click();
    await expect(reason).toBeFocused();
    await reason.fill('   ');
    await confirm.click();
    await expect(page.getByText('Please provide a reason for rejecting this payment.')).toBeVisible();

    await reason.fill('Amount not in the bank');
    await confirm.click();
    await expect(page.getByText(/Payment PAY-\S+ rejected\./)).toBeVisible();
    await expect(row).toHaveCount(0);
    expect(await cardValue(page, 'Verification Queue')).toBe(waiting - 1);
    expect((await collection(page)).collected).toBe(collected);

    await customerPage.goto(`/invoices/${invoiceId}`);
    await expect(customerPage.getByRole('row').filter({ hasText: 'Amount not in the bank' })).toContainText('REJECTED');
    await expect(customerPage.getByRole('button', { name: `Pay Now (${money(10000)})` })).toBeEnabled();
  });

  test('officer and admin see the same numbers', async ({ officerPage, adminPage, customer }) => {
    await createPolicy(customer, -16);
    await runDailyCheck();
    await officerPage.goto('/officer/dashboard');
    await adminPage.goto('/admin/dashboard');
    for (const label of ['Collection Rate', 'Overdue Amount', 'Policies Due This Month']) {
      expect(await cardValue(officerPage, label), label).toBe(await cardValue(adminPage, label));
    }
    await officerPage.getByRole('button', { name: 'Renewals by Product' }).click();
    expect(await productRow(officerPage, LIFE)).toEqual(await productRow(adminPage, LIFE));
  });
});

test.describe('Dashboard: customer', () => {
  test('shows own policies, balance, waiting and verified payments', async ({ customerPage: page, customer }) => {
    const first = await createPolicy(customer);
    const second = await createPolicy(customer);
    await approvePayment(await pay(customer, first.invoiceId, 10000));
    await pay(customer, second.invoiceId, 3000);

    await page.goto('/customer/dashboard');
    expect(await cardValue(page, 'My Policies')).toBe(2);
    await expect(card(page, 'Outstanding Balance')).toContainText(money(10000));
    await expect(card(page, 'Awaiting Verification')).toContainText(`${money(3000)} under billing review`);
    await expect(card(page, 'Verified Paid')).toContainText(money(10000));
  });

  test('a new customer sees zeros, not errors', async ({ customerPage: page }) => {
    await page.goto('/customer/dashboard');
    expect(await cardValue(page, 'My Policies')).toBe(0);
    expect(await cardValue(page, 'Outstanding Balance')).toBe(0);
    expect(await cardValue(page, 'Verified Paid')).toBe(0);
    await expect(page.getByText('No open or overdue invoices right now.')).toBeVisible();
  });

  test("never shows another customer's data", async ({ customerPage: page }) => {
    const someoneElse = await createCustomer();
    const { policyNumber } = await createPolicy(someoneElse);
    await page.goto('/customer/dashboard');
    expect(await cardValue(page, 'My Policies')).toBe(0);
    await expect(page.getByText(policyNumber)).toHaveCount(0);
  });
});

test('Dashboard: shows an error message when the server fails', async ({ adminPage: page }) => {
  await page.route('**/api/v1/dashboard/summary', (route) =>
    route.fulfill({ status: 500, json: { success: false, message: 'Server is down' } })
  );
  await page.goto('/admin/dashboard');
  await expect(page.getByText('Server is down')).toBeVisible();
});

test.describe('Dashboard: invoice list', () => {
  test('shows the invoice status', async ({ customerPage: page, customer }) => {
    const { policyNumber } = await createPolicy(customer);
    await page.goto('/customer/dashboard');
    await expect(page.getByRole('row').filter({ hasText: policyNumber })).toContainText('DUE');
  });

  test('shows the late fee amount', async ({ customerPage: page, customer }) => {
    const { policyNumber } = await createPolicy(customer, -16);
    await runDailyCheck();
    await page.goto('/customer/dashboard');
    const row = page.getByRole('row').filter({ hasText: policyNumber });
    await expect(row).toContainText('OVERDUE');
    await expect(row).toContainText(`Includes ${money(200)} late fee`);
  });
});
