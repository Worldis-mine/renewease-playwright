import { approvePayment, createPolicy, getInvoice, pay, runDailyCheck } from '../support/api';
import { daysFromToday, money } from '../support/dates';
import { setPaymentDate } from '../support/db';
import { payInBrowser } from '../support/fake-checkout';
import { card, expect, status, test } from '../support/test';

// Rules: 15 days of grace after the due date. From day 16 the invoice is OVERDUE and gets one 2% late fee.

test.describe('Overdue: happy path', () => {
  test('day 16: the invoice becomes OVERDUE and gets a 2% late fee', async ({ customer, customerPage, adminPage }) => {
    const { invoiceId } = await createPolicy(customer, -16);

    // The admin starts the same check that the server runs every day
    await adminPage.goto('/invoices');
    await adminPage.getByRole('button', { name: 'Evaluate Overdue / Lapse' }).click();
    await expect(adminPage.getByText(/Lifecycle check complete/)).toBeVisible();

    await customerPage.goto(`/invoices/${invoiceId}`);
    await expect(status(customerPage)).toHaveText('OVERDUE');
    await expect(customerPage.getByText(`A one-time 2% late fee of ${money(200)} has been added.`)).toBeVisible();
    await expect(card(customerPage, 'Remaining Installment')).toContainText(money(10200));
  });

  test('customer pays the overdue invoice with the fee and the policy becomes ACTIVE', async ({
    customer,
    customerPage,
    officerPage,
  }) => {
    const policy = await createPolicy(customer, -16);
    await runDailyCheck();
    await customerPage.goto(`/invoices/${policy.invoiceId}`);
    await payInBrowser(customerPage, 10200, 'success');
    await expect(card(customerPage, 'Awaiting Verification')).toContainText(money(10200));

    await officerPage.goto('/payments');
    await officerPage
      .getByRole('row')
      .filter({ hasText: customer.fullName })
      .getByRole('button', { name: 'Verify' })
      .click();
    await expect(officerPage.getByText(/status is now PAID/)).toBeVisible();

    await customerPage.goto(`/policies/${policy.id}`);
    await expect(status(customerPage)).toHaveText('ACTIVE');
  });

  test('the late fee does not count as policy premium', async ({ customer, customerPage: page }) => {
    const policy = await createPolicy(customer, -16);
    await runDailyCheck();
    await approvePayment(await pay(customer, policy.invoiceId, 10200));

    // ₹10,000 was premium and ₹200 was the fee, so ₹1,10,000 of ₹1,20,000 is left
    for (const path of [`/invoices/${policy.invoiceId}`, `/policies/${policy.id}`]) {
      await page.goto(path);
      await expect(card(page, 'Total Policy Premium')).toContainText(`Paid: ${money(10000)}`);
      await expect(card(page, 'Total Policy Premium')).toContainText(`Remaining: ${money(110000)}`);
    }
  });
});

test.describe('Overdue: edge cases', () => {
  test('day 15, the last day of grace: still DUE and no fee', async ({ customer, customerPage: page }) => {
    const { invoiceId } = await createPolicy(customer, -15);
    await runDailyCheck();
    await page.goto(`/invoices/${invoiceId}`);
    await expect(status(page)).toHaveText('DUE');
    await expect(card(page, 'Late Fee')).toContainText(`${money(0)} (Not applied)`);
    await expect(card(page, 'Remaining Installment')).toContainText(money(10000));
  });

  test('the late fee is added only once', async ({ customer, customerPage: page }) => {
    const { invoiceId } = await createPolicy(customer, -20);
    await runDailyCheck();
    await runDailyCheck();
    await runDailyCheck();
    await page.goto(`/invoices/${invoiceId}`);
    await expect(card(page, 'Late Fee')).toContainText(money(200));
    await expect(card(page, 'Remaining Installment')).toContainText(money(10200));
  });

  test('part paid in time: the fee is 2% of the rest only', async ({ customer, customerPage: page }) => {
    const { invoiceId } = await createPolicy(customer, -17);
    const paymentId = await pay(customer, invoiceId, 4000);
    await setPaymentDate(paymentId, daysFromToday(-3));
    await approvePayment(paymentId);
    await runDailyCheck();

    await page.goto(`/invoices/${invoiceId}`);
    await expect(status(page)).toHaveText('OVERDUE');
    await expect(card(page, 'Late Fee')).toContainText(money(120)); // 2% of 6,000
    await expect(card(page, 'Remaining Installment')).toContainText(money(6120));
  });

  test('paid in time but the officer was slow: no late fee', async ({ customer, customerPage: page }) => {
    const { invoiceId } = await createPolicy(customer, -17);
    const paymentId = await pay(customer, invoiceId, 10000);
    await setPaymentDate(paymentId, daysFromToday(-3));
    await runDailyCheck();
    await page.goto(`/invoices/${invoiceId}`);
    await expect(status(page)).toHaveText('DUE');
    await expect(card(page, 'Late Fee')).toContainText('Not applied');

    await approvePayment(paymentId);
    await page.reload();
    await expect(status(page)).toHaveText('PAID');
  });

  test('one second decides: 23:59:59 on the last grace day is in time, 00:00:00 is late', async ({ customer }) => {
    const inTime = await createPolicy(customer, -17); // the last grace day was 2 days ago
    const tooLate = await createPolicy(customer, -17);
    await setPaymentDate(await pay(customer, inTime.invoiceId, 10000), daysFromToday(-2), '23:59:59');
    await setPaymentDate(await pay(customer, tooLate.invoiceId, 10000), daysFromToday(-1), '00:00:00');
    await runDailyCheck();
    expect((await getInvoice(inTime.invoiceId)).lateFeeAmount).toBe(0);
    expect((await getInvoice(tooLate.invoiceId)).lateFeeAmount).toBe(200);
  });
});

test.describe('Overdue: negative cases', () => {
  test('officers and customers have no button to start the overdue check', async ({ officerPage, customerPage }) => {
    for (const page of [officerPage, customerPage]) {
      await page.goto('/invoices');
      await expect(page.getByPlaceholder(/^Search invoice/)).toBeVisible();
      await expect(page.getByRole('button', { name: 'Evaluate Overdue / Lapse' })).toHaveCount(0);
    }
  });

  test('paying without the late fee leaves the fee unpaid', async ({ customer, customerPage: page }) => {
    const { invoiceId } = await createPolicy(customer, -16);
    await runDailyCheck();
    await approvePayment(await pay(customer, invoiceId, 10000));
    await page.goto(`/invoices/${invoiceId}`);
    await expect(status(page)).not.toHaveText('PAID');
    await expect(card(page, 'Remaining Installment')).toContainText(money(200));
  });

  test('a paid invoice never becomes overdue', async ({ customer, customerPage: page }) => {
    const { invoiceId } = await createPolicy(customer, -16);
    await approvePayment(await pay(customer, invoiceId, 10000));
    await runDailyCheck();
    await page.goto(`/invoices/${invoiceId}`);
    await expect(status(page)).toHaveText('PAID');
    await expect(card(page, 'Late Fee')).toContainText('Not applied');
  });
});
