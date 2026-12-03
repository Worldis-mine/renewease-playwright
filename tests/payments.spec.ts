import { readFileSync } from 'fs';
import { approvePayment, asOfficer, call, createPolicy, Customer, getInvoice, getPolicy, pay, request } from '../support/api';
import { money } from '../support/dates';
import { payInBrowser } from '../support/fake-checkout';
import { card, expect, status, test } from '../support/test';

const PAID_MESSAGE = /Payment succeeded in Razorpay Test Mode and signature verified/;

/** The officer approves the payment this customer just made in the browser. */
async function approveWaitingPayment(customer: Customer, invoiceId: number) {
  const { content } = await call('GET', `/payments?invoiceId=${invoiceId}`, customer);
  const waiting = content.filter((p: any) => p.gatewayStatus === 'SUCCESS' && p.verificationStatus === 'PENDING');
  expect(waiting).toHaveLength(1);
  await approvePayment(waiting[0].id);
}

test.describe('Payments: happy path', () => {
  test('customer pays in full, officer verifies, policy renews and the receipt downloads', async ({
    customer,
    customerPage,
    officerPage,
  }) => {
    const policy = await createPolicy(customer);
    const renewalBefore = (await getPolicy(policy.id)).renewalDate;

    // Customer pays. The balance must not change until an officer checks the payment.
    await customerPage.goto(`/invoices/${policy.invoiceId}`);
    await expect(status(customerPage)).toHaveText('DUE');
    await payInBrowser(customerPage, 10000, 'success');
    await expect(customerPage.getByText(PAID_MESSAGE)).toBeVisible();
    await expect(card(customerPage, 'Awaiting Verification')).toContainText(money(10000));
    await expect(card(customerPage, 'Already Paid')).toContainText(money(0));
    await expect(status(customerPage)).toHaveText('DUE');

    // Officer verifies it
    await officerPage.goto('/payments');
    const row = officerPage.getByRole('row').filter({ hasText: customer.fullName });
    await row.getByRole('button', { name: 'Verify' }).click();
    await expect(officerPage.getByText(/Verified payment .* status is now PAID/)).toBeVisible();

    // Customer sees it paid and can download the receipt
    await customerPage.reload();
    await expect(status(customerPage)).toHaveText('PAID');
    await expect(card(customerPage, 'Already Paid')).toContainText(money(10000));
    await expect(card(customerPage, 'Remaining Installment')).toContainText(money(0));
    await expect(customerPage.getByRole('button', { name: /^Pay Now/ })).toHaveCount(0);

    const downloading = customerPage.waitForEvent('download');
    await customerPage.getByRole('button', { name: /^REC-/ }).click();
    const receipt = await downloading;
    expect(receipt.suggestedFilename()).toMatch(/^REC-.*\.pdf$/);
    expect(readFileSync(await receipt.path()).subarray(0, 5).toString()).toBe('%PDF-');

    await customerPage.goto(`/policies/${policy.id}`);
    await expect(status(customerPage)).toHaveText('ACTIVE');
    const renewalAfter = (await getPolicy(policy.id)).renewalDate;
    expect(renewalAfter > renewalBefore, 'next renewal date moved forward').toBe(true);
  });

  test('customer pays in two parts', async ({ customer, customerPage: page }) => {
    const { invoiceId } = await createPolicy(customer);
    await page.goto(`/invoices/${invoiceId}`);
    await page.getByLabel('Partial Payment').check();
    await page.getByLabel(/^Amount to Pay/).fill('4000');
    await payInBrowser(page, 4000, 'success');
    await expect(page.getByText(PAID_MESSAGE)).toBeVisible();
    await expect(page.getByText(`Full Remaining (${money(6000)})`)).toBeVisible();

    await approveWaitingPayment(customer, invoiceId);
    await page.reload();
    await expect(status(page)).toHaveText('PARTIALLY PAID');
    await expect(card(page, 'Remaining Installment')).toContainText(money(6000));

    await payInBrowser(page, 6000, 'success');
    await expect(page.getByText(PAID_MESSAGE)).toBeVisible();
    await approveWaitingPayment(customer, invoiceId);
    await page.reload();
    await expect(status(page)).toHaveText('PAID');
  });
});

test.describe('Payments: edge cases', () => {
  test('customer closes the payment window, then pays', async ({ customer, customerPage: page }) => {
    const { invoiceId } = await createPolicy(customer);
    await page.goto(`/invoices/${invoiceId}`);
    await payInBrowser(page, 10000, 'close');
    await expect(page.getByText('Razorpay checkout window was closed before completing payment.')).toBeVisible();
    await expect(card(page, 'Awaiting Verification')).toContainText(money(0));

    await payInBrowser(page, 10000, 'success');
    await expect(page.getByText(PAID_MESSAGE)).toBeVisible();
  });

  test('a full payment waiting for the officer blocks paying again', async ({ customer, customerPage: page }) => {
    const { invoiceId } = await createPolicy(customer);
    await pay(customer, invoiceId, 10000);
    await page.goto(`/invoices/${invoiceId}`);
    await expect(page.getByText(/Your entire remaining balance .* awaiting Billing Officer verification/)).toBeVisible();
    await expect(page.getByRole('button', { name: /^Pay Now/ })).toHaveCount(0);

    const again = await request('POST', '/payments/razorpay/create-order', customer, { invoiceId, amount: 1 });
    expect(again.status).toBe(400);
  });

  test('the smallest payment, ₹1, is accepted', async ({ customer, customerPage: page }) => {
    const { invoiceId } = await createPolicy(customer);
    await page.goto(`/invoices/${invoiceId}`);
    await page.getByLabel('Partial Payment').check();
    await page.getByLabel(/^Amount to Pay/).fill('1');
    await payInBrowser(page, 1, 'success');
    await expect(page.getByText(`Full Remaining (${money(9999)})`)).toBeVisible();
  });
});

test.describe('Payments: negative cases', () => {
  test('a failed payment is recorded and the balance stays the same', async ({ customer, customerPage: page }) => {
    const { invoiceId } = await createPolicy(customer);
    await page.goto(`/invoices/${invoiceId}`);
    await payInBrowser(page, 10000, 'failure');
    await expect(page.getByText('Payment failed: Card declined by bank')).toBeVisible();
    await expect(page.getByRole('row').filter({ hasText: 'Card declined by bank' })).toContainText('FAILED');
    await expect(card(page, 'Remaining Installment')).toContainText(money(10000));
    await expect(page.getByRole('button', { name: /^Pay Now/ })).toBeEnabled();
  });

  test('a payment with a fake signature is refused', async ({ customer, customerPage: page }) => {
    const { invoiceId } = await createPolicy(customer);
    await page.goto(`/invoices/${invoiceId}`);
    await payInBrowser(page, 10000, 'tampered');
    await expect(page.getByText('Invalid Razorpay payment signature. Payment was not accepted.')).toBeVisible();
    await expect(card(page, 'Awaiting Verification')).toContainText(money(0));
    await expect(card(page, 'Already Paid')).toContainText(money(0));
  });

  test('officer rejects a payment: a reason is required and the customer still owes the money', async ({
    customer,
    customerPage,
    officerPage,
  }) => {
    const { invoiceId } = await createPolicy(customer);
    await pay(customer, invoiceId, 10000);

    await officerPage.goto('/payments');
    await officerPage
      .getByRole('row')
      .filter({ hasText: customer.fullName })
      .getByRole('button', { name: 'Reject' })
      .click();
    const reason = officerPage.getByPlaceholder('Provide a clear reason for rejecting this payment...');
    await officerPage.getByRole('button', { name: 'Confirm Reject' }).click();
    await expect(reason, 'an empty reason is not accepted').toBeFocused();

    await reason.fill('Money not received');
    await officerPage.getByRole('button', { name: 'Confirm Reject' }).click();
    await expect(officerPage.getByText(/Rejected payment .* Invoice balance was not modified/)).toBeVisible();

    await customerPage.goto(`/invoices/${invoiceId}`);
    await expect(customerPage.getByRole('row').filter({ hasText: 'Money not received' })).toContainText('REJECTED');
    await expect(card(customerPage, 'Remaining Installment')).toContainText(money(10000));
    await expect(customerPage.getByRole('button', { name: /^Pay Now/ })).toBeEnabled();
  });

  for (const amount of ['-5', '0', '0.99', '10000.01']) {
    test(`an amount of ${amount} is refused`, async ({ customer, customerPage: page }) => {
      const { invoiceId } = await createPolicy(customer);
      await page.goto(`/invoices/${invoiceId}`);
      await page.getByLabel('Partial Payment').check();
      const input = page.getByLabel(/^Amount to Pay/);
      await input.fill(amount);
      await page.getByRole('button', { name: /^Pay Now/ }).click();
      expect(await input.evaluate((el) => (el as HTMLInputElement).validity.valid)).toBe(false);
      await expect(page.getByRole('dialog', { name: 'Fake Razorpay' })).toHaveCount(0);

      // The server must refuse it too, because the page can be bypassed
      const order = await request('POST', '/payments/razorpay/create-order', customer, {
        invoiceId,
        amount: Number(amount),
      });
      expect(order.status).toBe(400);
    });
  }

  test('a customer cannot verify their own payment', async ({ customer, customerPage: page }) => {
    const { invoiceId } = await createPolicy(customer);
    const paymentId = await pay(customer, invoiceId, 10000);
    await page.goto(`/invoices/${invoiceId}`);
    await expect(card(page, 'Awaiting Verification')).toContainText(money(10000));
    await expect(page.getByRole('button', { name: 'Verify' })).toHaveCount(0);

    expect((await request('POST', `/payments/${paymentId}/verify`, customer)).status).toBe(403);
    expect((await getInvoice(invoiceId)).paidAmount).toBe(0);
  });

  test('a payment cannot be verified twice', async ({ customer }) => {
    const { invoiceId } = await createPolicy(customer);
    const paymentId = await pay(customer, invoiceId, 4000);
    await approvePayment(paymentId);
    const second = await request('POST', `/payments/${paymentId}/verify`, await asOfficer());
    expect(second.status).toBeGreaterThanOrEqual(400);
    expect(second.status).toBeLessThan(500);
    expect((await getInvoice(invoiceId)).paidAmount).toBe(4000);
  });
});
