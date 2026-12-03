import { expect, Page } from '@playwright/test';
import { newRazorpayPaymentId, razorpaySignature } from './api';

export type CheckoutResult = 'success' | 'failure' | 'close' | 'tampered';

/**
 * Replaces the Razorpay payment window with a small fake one that has four buttons.
 * Everything else (our page, our API, the signature check on the server) is the real app.
 */
export async function installFakeCheckout(page: Page) {
  await page.exposeFunction('e2ePaymentId', newRazorpayPaymentId);
  await page.exposeFunction('e2eSign', razorpaySignature);
  await page.route('https://checkout.razorpay.com/**', (route) =>
    route.fulfill({
      contentType: 'application/javascript',
      body: `
        window.Razorpay = class {
          constructor(options) { this.options = options; this.listeners = {}; }
          on(event, callback) { this.listeners[event] = callback; }
          open() {
            const box = document.createElement('div');
            box.setAttribute('role', 'dialog');
            box.setAttribute('aria-label', 'Fake Razorpay');
            box.style = 'position:fixed;inset:30% 30%;z-index:9999;background:#fff;border:2px solid #000;padding:20px';
            const paise = document.createElement('p');
            paise.textContent = 'Amount in paise: ' + this.options.amount;
            box.append(paise);
            const add = (name, action) => {
              const button = document.createElement('button');
              button.textContent = name;
              button.style = 'margin:8px;padding:8px;border:1px solid #000';
              button.onclick = () => { box.remove(); action(); };
              box.append(button);
            };
            const finish = async (tampered) => {
              const order = this.options.order_id;
              const payment = await window.e2ePaymentId();
              const signature = await window.e2eSign(order, payment);
              this.options.handler({
                razorpay_order_id: order,
                razorpay_payment_id: payment,
                razorpay_signature: tampered ? '0'.repeat(64) : signature,
              });
            };
            add('success', () => finish(false));
            add('tampered', () => finish(true));
            add('close', () => this.options.modal.ondismiss());
            add('failure', async () => this.listeners['payment.failed']({
              error: { description: 'Card declined by bank', metadata: { payment_id: await window.e2ePaymentId() } },
            }));
            document.body.append(box);
          }
        };`,
    })
  );
}

/** Clicks "Pay Now", checks the amount sent to Razorpay, then picks what happens in the payment window. */
export async function payInBrowser(page: Page, amount: number, result: CheckoutResult) {
  await page.getByRole('button', { name: /^Pay Now/ }).click();
  const checkout = page.getByRole('dialog', { name: 'Fake Razorpay' });
  await expect(checkout).toContainText(`Amount in paise: ${amount * 100}`);
  await checkout.getByRole('button', { name: result }).click();
}
