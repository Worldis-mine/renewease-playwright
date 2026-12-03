import { Page } from '@playwright/test';
import { asAdmin, call, createCustomer, createPolicy } from '../support/api';
import { ADMIN, CUSTOMER_PASSWORD, OFFICER } from '../support/config';
import { expect, test } from '../support/test';

type AccountType = 'Administrator' | 'Billing Officer' | 'Customer';

async function chooseAccountType(page: Page, type: AccountType) {
  await page.goto('/login');
  await page.getByRole('button', { name: new RegExp(`^${type}`) }).click();
}

async function logIn(page: Page, type: AccountType, username: string, password: string) {
  await chooseAccountType(page, type);
  await page.getByLabel('Email or Username').fill(username);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: `Sign In as ${type}` }).click();
}

test.describe('Login: happy path', () => {
  test('admin logs in and sees the admin dashboard', async ({ page }) => {
    await logIn(page, 'Administrator', ADMIN.username, ADMIN.password);
    await expect(page).toHaveURL('/admin/dashboard');
    await expect(page.getByRole('heading', { name: 'Admin Governance Dashboard' })).toBeVisible();
  });

  test('billing officer logs in and sees the officer dashboard', async ({ page }) => {
    await logIn(page, 'Billing Officer', OFFICER.username, OFFICER.password);
    await expect(page).toHaveURL('/officer/dashboard');
    await expect(page.getByRole('heading', { name: 'Billing Officer Workspace' })).toBeVisible();
  });

  test('customer logs in with a username', async ({ page, customer }) => {
    await logIn(page, 'Customer', customer.username, CUSTOMER_PASSWORD);
    await expect(page).toHaveURL('/customer/dashboard');
    await expect(page.getByRole('heading', { name: `Welcome, ${customer.fullName}` })).toBeVisible();
  });

  test('customer logs in with an email', async ({ page, customer }) => {
    await logIn(page, 'Customer', customer.email, CUSTOMER_PASSWORD);
    await expect(page).toHaveURL('/customer/dashboard');
  });

  test('signing out closes the session', async ({ page, customer }) => {
    await logIn(page, 'Customer', customer.username, CUSTOMER_PASSWORD);
    await expect(page).toHaveURL('/customer/dashboard');
    await page.getByRole('button', { name: 'Sign Out' }).click();
    await expect(page).toHaveURL('/login');

    await page.goto('/customer/dashboard');
    await expect(page).toHaveURL('/login');
  });
});

test.describe('Login: edge cases', () => {
  test('spaces around the username are ignored', async ({ page, customer }) => {
    await logIn(page, 'Customer', `  ${customer.username}  `, CUSTOMER_PASSWORD);
    await expect(page).toHaveURL('/customer/dashboard');
  });

  test('the user stays logged in after a page refresh', async ({ page, customer }) => {
    await logIn(page, 'Customer', customer.username, CUSTOMER_PASSWORD);
    await expect(page).toHaveURL('/customer/dashboard');
    await page.reload();
    await expect(page.getByRole('heading', { name: `Welcome, ${customer.fullName}` })).toBeVisible();
  });

  test('an invalid session token sends the user back to login', async ({ openAs, customer }) => {
    const page = await openAs({ token: 'not-a-real-token', user: customer.user });
    await page.goto('/customer/dashboard');
    await expect(page).toHaveURL('/login');
  });
});

test.describe('Login: negative cases', () => {
  test('wrong password is refused', async ({ page, customer }) => {
    await logIn(page, 'Customer', customer.username, 'wrong-password');
    await expect(page.getByText('Bad credentials')).toBeVisible();
    await expect(page).toHaveURL('/login');
  });

  test('unknown user gets the same message as a wrong password', async ({ page, customer }) => {
    await logIn(page, 'Customer', customer.username, 'wrong-password');
    await expect(page.getByText('Bad credentials')).toBeVisible();

    // Same message, so nobody can find out which usernames exist
    await logIn(page, 'Customer', 'nobody-with-this-name', 'wrong-password');
    await expect(page.getByText('Bad credentials')).toBeVisible();
  });

  test('customer cannot log in as an administrator', async ({ page, customer }) => {
    await logIn(page, 'Administrator', customer.username, CUSTOMER_PASSWORD);
    await expect(page.getByText('Selected account type does not match your registered role.')).toBeVisible();
    await expect(page).toHaveURL('/login');
  });

  test('empty fields are not submitted', async ({ page }) => {
    let loginRequests = 0;
    page.on('request', (request) => {
      if (request.url().endsWith('/auth/login')) loginRequests++;
    });
    await chooseAccountType(page, 'Customer');
    const signIn = page.getByRole('button', { name: 'Sign In as Customer' });

    await signIn.click();
    await expect(page.getByLabel('Email or Username')).toBeFocused();

    await page.getByLabel('Email or Username').fill('someone');
    await signIn.click();
    await expect(page.getByLabel('Password', { exact: true })).toBeFocused();
    expect(loginRequests).toBe(0);
  });

  test('a disabled customer cannot log in', async ({ page, customer }) => {
    await call('PATCH', `/users/${customer.id}/status`, await asAdmin(), { accountStatus: 'DISABLED' });
    await logIn(page, 'Customer', customer.username, CUSTOMER_PASSWORD);
    await expect(page.getByText(/disabled/i)).toBeVisible();
    await expect(page).toHaveURL('/login');
  });

  test('a visitor who is not logged in is sent to login', async ({ page }) => {
    for (const path of ['/admin/dashboard', '/officer/dashboard', '/customer/dashboard', '/invoices', '/payments']) {
      await page.goto(path);
      await expect(page).toHaveURL('/login');
    }
  });

  test('customer cannot open staff pages', async ({ customerPage }) => {
    for (const path of ['/admin/dashboard', '/officer/dashboard']) {
      await customerPage.goto(path);
      await expect(customerPage).toHaveURL('/unauthorized');
      await expect(customerPage.getByText('Access Denied')).toBeVisible();
    }
  });

  test("customer cannot open another customer's invoice", async ({ customerPage }) => {
    const someoneElse = await createCustomer();
    const { invoiceId } = await createPolicy(someoneElse);
    const response = customerPage.waitForResponse((r) => r.url().endsWith(`/invoices/${invoiceId}`) && r.request().resourceType() !== 'document');
    await customerPage.goto(`/invoices/${invoiceId}`);
    expect([403, 404]).toContain((await response).status());
    await expect(customerPage.getByRole('link', { name: 'Back to Invoices' })).toBeVisible();
    await expect(customerPage.getByText(someoneElse.fullName)).toHaveCount(0);
  });
});
