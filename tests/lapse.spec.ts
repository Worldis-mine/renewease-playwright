import { approvePayment, asAdmin, asOfficer, call, createPolicy, getPolicy, pay, request, runDailyCheck } from '../support/api';
import { daysFromToday, money } from '../support/dates';
import { query, setPaymentDate } from '../support/db';
import { payInBrowser } from '../support/fake-checkout';
import { card, expect, status, test } from '../support/test';

// Rules: from day 31 after the due date an unpaid invoice and its policy are LAPSED.
// Then only an admin can reinstate the policy, and the customer gets 30 days to pay.

test.describe('Lapse: happy path', () => {
  test('day 31: the invoice and the policy become LAPSED and paying is blocked', async ({
    customer,
    customerPage: page,
  }) => {
    const policy = await createPolicy(customer, -31);
    await runDailyCheck();

    await page.goto(`/invoices/${policy.invoiceId}`);
    await expect(status(page)).toHaveText('LAPSED');
    await expect(page.getByText(/Administrator reinstatement of the policy is required/)).toBeVisible();
    await expect(page.getByRole('button', { name: /^Pay Now/ })).toHaveCount(0);

    await page.goto(`/policies/${policy.id}`);
    await expect(status(page)).toHaveText('LAPSED');
  });

  test('admin reinstates, customer pays, officer verifies: the policy is ACTIVE again', async ({
    customer,
    customerPage,
    adminPage,
    officerPage,
  }) => {
    const policy = await createPolicy(customer, -31);
    await runDailyCheck();

    await adminPage.goto(`/policies/${policy.id}`);
    await adminPage.getByRole('button', { name: 'Reinstate Policy' }).click();
    await adminPage.getByPlaceholder(/^Enter mandatory justification/).fill('Customer was in hospital');
    await adminPage.getByRole('button', { name: 'Confirm Reinstate' }).click();
    await expect(adminPage.getByText(/Policy unlocked to PENDING_RENEWAL/)).toBeVisible();
    await expect(status(adminPage)).toHaveText('PENDING RENEWAL');

    // The next daily check must not lapse it again
    await runDailyCheck();
    await customerPage.goto(`/invoices/${policy.invoiceId}`);
    await expect(status(customerPage)).toHaveText('OVERDUE');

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
});

test.describe('Lapse: edge cases', () => {
  test('day 30: still OVERDUE, so the customer can still pay', async ({ customer, customerPage: page }) => {
    const { invoiceId } = await createPolicy(customer, -30);
    await runDailyCheck();
    await page.goto(`/invoices/${invoiceId}`);
    await expect(status(page)).toHaveText('OVERDUE');
    await expect(page.getByRole('button', { name: `Pay Now (${money(10200)})` })).toBeEnabled();
  });

  test('paid in full but not verified yet: the policy does not lapse', async ({ customer, customerPage: page }) => {
    const policy = await createPolicy(customer, -31);
    const paymentId = await pay(customer, policy.invoiceId, 10000);
    await setPaymentDate(paymentId, daysFromToday(-20));
    await runDailyCheck();
    expect((await getPolicy(policy.id)).status).not.toBe('LAPSED');

    await approvePayment(paymentId);
    await page.goto(`/policies/${policy.id}`);
    await expect(status(page)).toHaveText('ACTIVE');
  });

  test('only part paid: the policy still lapses', async ({ customer, customerPage: page }) => {
    const policy = await createPolicy(customer, -31);
    await approvePayment(await pay(customer, policy.invoiceId, 4000));
    await runDailyCheck();
    await page.goto(`/policies/${policy.id}`);
    await expect(status(page)).toHaveText('LAPSED');
  });

  test('reinstated but not paid within 30 days: the policy lapses again', async ({ customer, customerPage: page }) => {
    const policy = await createPolicy(customer, -31);
    await runDailyCheck();
    await call('POST', `/policies/${policy.id}/reinstate`, await asAdmin(), { reinstatementReason: 'Second chance' });
    await page.goto(`/invoices/${policy.invoiceId}`);
    await expect(status(page)).toHaveText('OVERDUE');

    const setLapseDate = (date: string) =>
      query('UPDATE invoices SET lapse_date = $1 WHERE id = $2', [date, policy.invoiceId]);

    await setLapseDate(daysFromToday(0)); // today is the last day to pay
    await runDailyCheck();
    expect((await getPolicy(policy.id)).status).not.toBe('LAPSED');

    await setLapseDate(daysFromToday(-1)); // the last day was yesterday
    await runDailyCheck();
    await page.goto(`/policies/${policy.id}`);
    await expect(status(page)).toHaveText('LAPSED');
  });
});

test.describe('Lapse: negative cases', () => {
  test('officer and customer cannot reinstate a policy', async ({ customer, customerPage, officerPage }) => {
    const policy = await createPolicy(customer, -31);
    await runDailyCheck();
    for (const page of [officerPage, customerPage]) {
      await page.goto(`/policies/${policy.id}`);
      await expect(status(page)).toHaveText('LAPSED');
      await expect(page.getByRole('button', { name: 'Reinstate Policy' })).toHaveCount(0);
    }
    for (const session of [await asOfficer(), customer]) {
      const result = await request('POST', `/policies/${policy.id}/reinstate`, session, { reinstatementReason: 'Please' });
      expect(result.status).toBe(403);
    }
    expect((await getPolicy(policy.id)).status).toBe('LAPSED');
  });

  test('admin must give a reason', async ({ customer, adminPage: page }) => {
    const policy = await createPolicy(customer, -31);
    await runDailyCheck();
    await page.goto(`/policies/${policy.id}`);
    await page.getByRole('button', { name: 'Reinstate Policy' }).click();
    const reason = page.getByPlaceholder(/^Enter mandatory justification/);

    await page.getByRole('button', { name: 'Confirm Reinstate' }).click();
    await expect(reason).toBeFocused();
    await reason.fill('   ');
    await page.getByRole('button', { name: 'Confirm Reinstate' }).click();
    await expect(page.getByText('Reinstatement reason is required.')).toBeVisible();
    expect((await getPolicy(policy.id)).status).toBe('LAPSED');
  });

  test('a lapsed invoice cannot be paid through the API', async ({ customer }) => {
    const { invoiceId } = await createPolicy(customer, -31);
    await runDailyCheck();
    const order = await request('POST', '/payments/razorpay/create-order', customer, { invoiceId, amount: 10200 });
    expect(order.status).toBe(400);
  });

  test('a lapsed policy gets no new invoice', async ({ customer, adminPage: page }) => {
    const policy = await createPolicy(customer, -31);
    await runDailyCheck();
    await page.goto(`/policies/${policy.id}`);
    await expect(status(page)).toHaveText('LAPSED');
    await expect(page.getByRole('button', { name: 'Generate Current Cycle Invoice' })).toHaveCount(0);
    expect((await request('POST', '/invoices/generate', await asAdmin(), { policyId: policy.id })).status).toBe(400);
  });

  test('an active policy cannot be reinstated', async ({ customer, adminPage: page }) => {
    const policy = await createPolicy(customer);
    await approvePayment(await pay(customer, policy.invoiceId, 10000));
    await page.goto(`/policies/${policy.id}`);
    await expect(status(page)).toHaveText('ACTIVE');
    await expect(page.getByRole('button', { name: 'Reinstate Policy' })).toHaveCount(0);
    const result = await request('POST', `/policies/${policy.id}/reinstate`, await asAdmin(), { reinstatementReason: 'x' });
    expect(result.status).toBe(400);
  });
});
