import { createHmac } from 'crypto';
import { approvePayment, asAdmin, asOfficer, call, createCustomer, createPolicy, getInvoice, newRazorpayPaymentId, pay, request } from '../support/api';
import { API_URL, RAZORPAY_WEBHOOK_SECRET } from '../support/config';
import { money } from '../support/dates';
import { expect, test } from '../support/test';

test.describe('Every page opens without an error', () => {
  const shared = ['/policies', '/invoices', '/payments', '/receipts', '/reminders', '/profile'];
  const staff = [...shared, '/policies/new', '/policies/upload', '/customers'];
  const pages = {
    admin: [...staff, '/admin/dashboard', '/audit-logs'],
    officer: [...staff, '/officer/dashboard'],
    customer: [...shared, '/customer/dashboard'],
  };

  for (const role of ['admin', 'officer', 'customer'] as const) {
    test(role, async ({ customer, adminPage, officerPage, customerPage }) => {
      const policy = await createPolicy(customer);
      await approvePayment(await pay(customer, policy.invoiceId, 4000));
      const page = { admin: adminPage, officer: officerPage, customer: customerPage }[role];
      const failed: string[] = [];
      page.on('response', (r) => {
        if (r.status() >= 400) failed.push(`${r.status()} ${r.url()}`);
      });
      for (const path of [...pages[role], `/policies/${policy.id}`, `/invoices/${policy.invoiceId}`]) {
        await page.goto(path);
        await page.waitForLoadState('networkidle');
        await expect(page).toHaveURL(path);
        await expect(page.getByRole('main').getByRole('heading', { level: 1 })).toBeVisible();
        await expect(page.getByRole('main').getByText(/undefined|NaN|\[object|Invalid Date|UNKNOWN/)).toHaveCount(0);
      }
      expect(failed).toEqual([]);
    });
  }
});

test.describe('Invoices', () => {
  test('"Generate Due Invoices" makes one invoice for a policy that is due, and only once', async ({ adminPage: page, customer }) => {
    const { policyNumber, invoiceId } = await createPolicy(customer, -31);
    // Full payment moves the policy to its next installment, which is already due
    await approvePayment(await pay(customer, invoiceId, 10000));
    const count = async () => (await request('GET', '/invoices?size=50', customer)).data.totalElements;
    expect(await count()).toBe(1);

    await page.goto('/invoices');
    const generate = page.getByRole('button', { name: 'Generate Due Invoices' });
    for (let i = 0; i < 2; i++) {
      const done = page.waitForResponse((r) => r.url().includes('/invoices/generate-due'));
      await generate.click();
      expect((await done).status()).toBeLessThan(300);
      await expect(generate).toBeEnabled();
      expect(await count()).toBe(2);
    }
    await page.getByPlaceholder(/^Search invoice/).fill(policyNumber);
    await expect(page.getByRole('row').filter({ hasText: policyNumber })).toHaveCount(2);
  });

  test('the same installment cannot be invoiced twice', async ({ customer }) => {
    const { id } = await createPolicy(customer);
    const again = await request('POST', '/invoices/generate', await asAdmin(), { policyId: id });
    expect(again.status).toBeGreaterThanOrEqual(400);
    expect(again.status).toBeLessThan(500);
  });
});

test.describe('Receipts', () => {
  test('customer finds and downloads their receipt, and nobody else can', async ({ customer, customerPage: page }) => {
    const { invoiceId } = await createPolicy(customer);
    await approvePayment(await pay(customer, invoiceId, 4000));
    await page.goto('/receipts');
    const row = page.getByRole('row').filter({ hasText: 'REC-' });
    await expect(row).toHaveCount(1);
    await expect(row).toContainText(money(4000));
    const downloading = page.waitForEvent('download');
    await row.getByRole('button').click();
    expect((await downloading).suggestedFilename()).toMatch(/\.pdf$/);

    const receiptId = (await call('GET', '/receipts', customer)).content[0].id;
    const other = await createCustomer();
    for (const path of ['', '/download', '/download-url']) {
      expect((await request('GET', `/receipts/${receiptId}${path}`, other)).status).toBe(403);
    }
    expect((await call('GET', '/receipts', other)).content).toEqual([]);
  });

  test('a rejected payment gets no receipt', async ({ customer }) => {
    const { invoiceId } = await createPolicy(customer);
    const paymentId = await pay(customer, invoiceId, 4000);
    await call('POST', `/payments/${paymentId}/reject`, await asOfficer(), { rejectionReason: 'No money received' });
    expect((await call('GET', '/receipts', customer)).content).toEqual([]);
  });
});

test.describe('Razorpay webhook', () => {
  async function send(orderId: string, secret: string) {
    const body = JSON.stringify({
      event: 'payment.captured',
      payload: { payment: { entity: { id: newRazorpayPaymentId(), order_id: orderId, amount: 400000, currency: 'INR', status: 'captured' } } },
    });
    const response = await fetch(`${API_URL}/payments/razorpay/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': createHmac('sha256', secret).update(body).digest('hex') },
      body,
    });
    return response.status;
  }

  test('a real message records the payment, a fake one is refused', async ({ customer }) => {
    const { invoiceId } = await createPolicy(customer);
    const { orderId } = await call('POST', '/payments/razorpay/create-order', customer, { invoiceId, amount: 4000 });
    const waiting = async () =>
      Number((await call('GET', `/payments/invoice/${invoiceId}/summary`, customer)).pendingVerificationAmount);

    expect(await send(orderId, 'wrong-key')).toBeGreaterThanOrEqual(400);
    expect(await waiting()).toBe(0);
    expect(await send(orderId, RAZORPAY_WEBHOOK_SECRET)).toBe(200);
    expect(await waiting()).toBe(4000);
    expect(await send(orderId, RAZORPAY_WEBHOOK_SECRET)).toBe(200); // Razorpay may send it twice
    expect(await waiting()).toBe(4000);
    expect((await getInvoice(invoiceId)).paidAmount).toBe(0);
  });
});

test.describe('Audit trail', () => {
  test('admin sees who verified a payment', async ({ adminPage: page, customer }) => {
    const { invoiceId } = await createPolicy(customer);
    const paymentId = await pay(customer, invoiceId, 4000);
    await approvePayment(paymentId);
    await page.goto('/audit-logs');
    await page.getByPlaceholder('Entity ID').fill(String(paymentId));
    const row = page.getByRole('row').filter({ hasText: 'PAYMENT_VERIFIED' }).first();
    await expect(row).toContainText('e2eofficer');
    await row.getByRole('button', { name: 'Inspect' }).click();
    await expect(page.getByText('New Value')).toBeVisible();
  });

  test('only an admin can read it', async ({ officerPage, customer }) => {
    await officerPage.goto('/audit-logs');
    await expect(officerPage).toHaveURL('/unauthorized');
    expect((await request('GET', '/audit-logs', await asOfficer())).status).toBe(403);
    expect((await request('GET', '/audit-logs', customer)).status).toBe(403);
    expect((await request('GET', '/audit-logs')).status).toBe(401);
  });
});
