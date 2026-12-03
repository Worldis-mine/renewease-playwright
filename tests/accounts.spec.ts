import { createHash, randomUUID } from 'crypto';
import { Page } from '@playwright/test';
import { asAdmin, asOfficer, createCustomer, Customer, request, uniqueNumber } from '../support/api';
import { CUSTOMER_PASSWORD } from '../support/config';
import { query } from '../support/db';
import { waitForEmail } from '../support/mail';
import { expect, test } from '../support/test';

async function logInAsCustomer(page: Page, username: string, password: string) {
  await page.goto('/login');
  await page.getByRole('button', { name: /^Customer/ }).click();
  await page.getByLabel('Email or Username').fill(username);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign In as Customer' }).click();
}

test.describe('Registration', () => {
  async function fillForm(page: Page, values: Record<string, string>) {
    await page.goto('/register');
    for (const [id, value] of Object.entries(values)) await page.locator(`#${id}`).fill(value);
    await page.getByRole('button', { name: 'Create Customer Account' }).click();
  }

  const newAccount = () => {
    const n = uniqueNumber();
    return {
      fullName: 'New Person',
      username: `new${n}`,
      email: `new${n}@e2e.test`,
      password: CUSTOMER_PASSWORD,
      confirmPassword: CUSTOMER_PASSWORD,
    };
  };

  test('a new customer registers and logs in', async ({ page }) => {
    const account = newAccount();
    await fillForm(page, account);
    await page.getByRole('link', { name: 'Go to Sign In' }).click();
    await expect(page).toHaveURL('/login');
    await logInAsCustomer(page, account.username, account.password);
    await expect(page.getByRole('heading', { name: 'Welcome, New Person' })).toBeVisible();
  });

  test('a username or email that is taken is refused', async ({ page, customer }) => {
    await fillForm(page, { ...newAccount(), username: customer.username.toUpperCase() });
    await expect(page.getByText(/Username .*(taken|registered|exists)/i)).toBeVisible();
    await fillForm(page, { ...newAccount(), email: customer.email.toUpperCase() });
    await expect(page.getByText(/Email .*(taken|registered|exists)/i)).toBeVisible();
    await expect(page.getByRole('link', { name: 'Go to Sign In' })).toHaveCount(0);
  });

  test('passwords must match', async ({ page }) => {
    await fillForm(page, { ...newAccount(), confirmPassword: 'something-else' });
    await expect(page.getByText('Password and Confirm Password do not match.')).toBeVisible();
  });

  test('the server refuses a short password and ignores a requested admin role', async () => {
    const short = await request('POST', '/auth/register', undefined, { ...newAccount(), password: 'abc', confirmPassword: 'abc' });
    expect(short.status).toBe(400);

    const account = newAccount();
    await request('POST', '/auth/register', undefined, { ...account, role: 'ROLE_ADMIN', selectedRole: 'ADMIN' });
    const asAdminLogin = await request('POST', '/auth/login', undefined, {
      username: account.username,
      password: account.password,
      selectedRole: 'ADMIN',
    });
    expect(asAdminLogin.status).not.toBe(200);
  });
});

test.describe('Forgotten password', () => {
  async function askForLink(page: Page, email: string) {
    await page.goto('/forgot-password');
    await page.locator('#email').fill(email);
    await page.locator('form button[type=submit]').click();
    await expect(page.locator('.bg-emerald-50')).toContainText(/reset link/i);
  }

  async function linkFromEmail(email: string) {
    const { body } = await waitForEmail(email, /password/i);
    const link = body.match(/\/reset-password\?token=\S+/);
    if (!link) throw new Error(`No reset link in this email: ${body}`);
    return link[0];
  }

  async function setNewPassword(page: Page, link: string, password: string) {
    await page.goto(link);
    await page.locator('#newPassword').fill(password);
    await page.locator('#confirmPassword').fill(password);
    await page.getByRole('button', { name: 'Reset Password' }).click();
  }

  test('customer gets a link by email and sets a new password', async ({ page, customer }) => {
    await askForLink(page, customer.email);
    const link = await linkFromEmail(customer.email);
    await setNewPassword(page, link, 'Brand-new-123');
    await expect(page.getByText(/success/i)).toBeVisible();

    await logInAsCustomer(page, customer.username, CUSTOMER_PASSWORD);
    await expect(page.getByText('Bad credentials')).toBeVisible();
    await logInAsCustomer(page, customer.username, 'Brand-new-123');
    await expect(page).toHaveURL('/customer/dashboard');
  });

  test('a link works only once', async ({ page, customer }) => {
    await askForLink(page, customer.email);
    const link = await linkFromEmail(customer.email);
    await setNewPassword(page, link, 'Brand-new-123');
    await expect(page.getByText(/success/i)).toBeVisible();
    await setNewPassword(page, link, 'Another-new-123');
    await expect(page.getByText(/Invalid or already used/)).toBeVisible();
  });

  test('an expired link is refused', async ({ page, customer }) => {
    await askForLink(page, customer.email);
    const link = await linkFromEmail(customer.email);
    await query("UPDATE users SET password_setup_expires_at = now() - interval '1 minute' WHERE id = $1", [customer.id]);
    await setNewPassword(page, link, 'Brand-new-123');
    await expect(page.getByText(/expired/)).toBeVisible();
  });

  test('an unknown email gets the same answer', async ({ page }) => {
    await askForLink(page, 'nobody@e2e.test');
  });
});

test.describe('Set Password page (activating an account)', () => {
  // New accounts are active at once, so the test turns one into an account that still waits for activation
  async function makeInactive(customer: Customer, validFor = '1 hour') {
    const token = randomUUID();
    await query(
      `UPDATE users SET account_status = 'PENDING_ACTIVATION', password_hash = NULL, password_setup_token_hash = $1,
       password_setup_expires_at = now() + $2::interval WHERE id = $3`,
      [createHash('sha256').update(token).digest('hex'), validFor, customer.id]
    );
    return token;
  }

  async function activate(page: Page, token: string, password: string, repeated = password) {
    await page.goto(`/set-password?token=${token}`);
    await expect(page.getByRole('heading', { name: 'Activate Account & Set Password' })).toBeVisible();
    await page.locator('#newPassword').fill(password);
    await page.locator('#confirmPassword').fill(repeated);
    await page.getByRole('button', { name: 'Set Password & Activate' }).click();
  }

  const statusOf = async (customer: Customer) =>
    (await request('GET', `/users/customers/${customer.id}`, await asAdmin())).data.accountStatus;

  test('customer cannot log in before, and can after setting a password', async ({ page, customer }) => {
    const token = await makeInactive(customer);
    await logInAsCustomer(page, customer.username, CUSTOMER_PASSWORD);
    await expect(page.locator('.bg-rose-50')).toBeVisible();
    await expect(page).toHaveURL('/login');

    await activate(page, token, 'My-first-123');
    await page.getByRole('link', { name: 'Proceed to Sign In' }).click();
    expect(await statusOf(customer)).toBe('ACTIVE');
    await logInAsCustomer(page, customer.username, 'My-first-123');
    await expect(page).toHaveURL('/customer/dashboard');
  });

  test('a short or different second password is refused', async ({ page, customer }) => {
    const token = await makeInactive(customer);
    await activate(page, token, 'My-first-123', 'Something-else-1');
    await expect(page.getByText('Passwords do not match.')).toBeVisible();
    await activate(page, token, 'short');
    await expect(page.getByRole('link', { name: 'Proceed to Sign In' })).toHaveCount(0);
    expect((await request('POST', '/auth/set-password', undefined, { token, newPassword: 'short' })).status).toBe(400);
    expect(await statusOf(customer)).toBe('PENDING_ACTIVATION');
  });

  test('a wrong, used or expired link is refused', async ({ page, customer }) => {
    await activate(page, 'made-up', 'My-first-123');
    await expect(page.getByText(/Invalid or already used/)).toBeVisible();

    const expired = await makeInactive(customer, '-1 minute');
    await activate(page, expired, 'My-first-123');
    await expect(page.getByText(/expired/)).toBeVisible();
    expect(await statusOf(customer)).toBe('PENDING_ACTIVATION');

    const token = await makeInactive(customer);
    await activate(page, token, 'My-first-123');
    await expect(page.getByRole('link', { name: 'Proceed to Sign In' })).toBeVisible();
    await activate(page, token, 'Second-try-123');
    await expect(page.getByText(/Invalid or already used/)).toBeVisible();
  });
});

test.describe('Profile', () => {
  test('customer changes their name and phone', async ({ customerPage: page }) => {
    // A slow server must not overwrite what the user is typing
    await page.route('**/auth/me', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, route.request().method() === 'GET' ? 1000 : 0));
      await route.continue();
    });
    await page.goto('/profile');
    await page.getByLabel('Full Name *').fill('Changed Name');
    await page.getByLabel('Phone Number').fill('+91-9000000001');
    await page.getByRole('button', { name: 'Save Changes' }).click();
    await expect(page.getByText(/updated/i)).toBeVisible();
    await page.reload();
    await expect(page.getByLabel('Full Name *')).toHaveValue('Changed Name');
    await expect(page.getByLabel('Phone Number')).toHaveValue('+91-9000000001');
  });

  test('an empty name is refused', async ({ customerPage: page, customer }) => {
    await page.goto('/profile');
    await expect(page.getByLabel('Full Name *')).toHaveValue(customer.fullName);
    await page.getByLabel('Full Name *').fill('   ');
    const saving = page.waitForResponse((r) => r.request().method() === 'PUT');
    await page.getByRole('button', { name: 'Save Changes' }).click();
    expect((await saving).status()).toBe(400);
    await page.reload();
    await expect(page.getByLabel('Full Name *')).toHaveValue(customer.fullName);
  });
});

test.describe('User management', () => {
  async function createAccount(page: Page, button: string, username: string) {
    await page.goto('/customers');
    if (button.includes('Officer')) await page.getByRole('button', { name: 'Billing Officers', exact: true }).click();
    await page.getByRole('button', { name: button }).click();
    await page.getByPlaceholder('John Smith').fill(`Person ${username}`);
    await page.getByPlaceholder('john.smith', { exact: true }).fill(username);
    await page.getByPlaceholder('john.smith@example.com').fill(`${username}@e2e.test`);
    await page.getByPlaceholder('Enter initial password').fill(CUSTOMER_PASSWORD);
    await page.getByRole('button', { name: 'Create Account' }).click();
  }

  const search = (page: Page, text: string) => page.getByPlaceholder('Search by name, username, or email...').fill(text);

  test('officer creates a customer who can log in at once', async ({ officerPage, page }) => {
    const username = `made${uniqueNumber()}`;
    await createAccount(officerPage, '+ Create Customer', username);
    await expect(officerPage.getByRole('button', { name: 'Create Account' })).toHaveCount(0);
    await search(officerPage, username);
    await expect(officerPage.getByRole('row').filter({ hasText: username })).toContainText('ACTIVE');
    await logInAsCustomer(page, username, CUSTOMER_PASSWORD);
    await expect(page).toHaveURL('/customer/dashboard');
  });

  test('admin creates a billing officer', async ({ adminPage: page }) => {
    const username = `off${uniqueNumber()}`;
    await createAccount(page, '+ Create Billing Officer', username);
    await search(page, username);
    await expect(page.getByRole('row').filter({ hasText: username })).toContainText('ACTIVE');
    const login = await request('POST', '/auth/login', undefined, {
      username,
      password: CUSTOMER_PASSWORD,
      selectedRole: 'BILLING_OFFICER',
    });
    expect(login.status).toBe(200);
  });

  test('a username that is taken is refused', async ({ officerPage: page, customer }) => {
    await createAccount(page, '+ Create Customer', customer.username);
    await expect(page.getByText(/already taken/)).toBeVisible();
  });

  test('officer edits a customer', async ({ officerPage: page, customer }) => {
    await page.goto('/customers');
    await search(page, customer.username);
    const row = page.getByRole('row').filter({ hasText: customer.username });
    await row.getByRole('button', { name: 'Edit' }).click();
    const form = page.locator('form').filter({ has: page.getByRole('button', { name: /Save/ }) });
    await form.locator('input').first().fill('Edited By Officer');
    await form.getByRole('button', { name: /Save/ }).click();
    await expect(row).toContainText('Edited By Officer');
  });

  test('admin disables a customer: their open session stops working', async ({ adminPage, customer, customerPage }) => {
    await customerPage.goto('/customer/dashboard');
    await expect(customerPage.getByText('Outstanding Balance')).toBeVisible();

    await adminPage.goto('/customers');
    await search(adminPage, customer.username);
    const row = adminPage.getByRole('row').filter({ hasText: customer.username });
    await row.getByRole('button', { name: 'Disable' }).click();
    await expect(row).toContainText('DISABLED');
    await customerPage.reload();
    await expect(customerPage).toHaveURL('/login');

    await row.getByRole('button', { name: 'Activate' }).click();
    await expect(row).toContainText('ACTIVE');
  });

  test('roles are enforced by the server', async ({ customer, officerPage }) => {
    const other = await createCustomer();
    expect((await request('GET', '/users/customers', customer)).status).toBe(403);
    expect((await request('GET', `/users/customers/${other.id}`, customer)).status).toBe(403);
    expect((await request('GET', '/users/billing-officers', await asOfficer())).status).toBe(403);
    expect((await request('PATCH', `/users/${other.id}/status`, await asOfficer(), { accountStatus: 'DISABLED' })).status).toBe(403);

    await officerPage.goto('/customers');
    await expect(officerPage.getByRole('button', { name: '+ Create Customer' })).toBeVisible();
    await expect(officerPage.getByRole('button', { name: 'Billing Officers', exact: true })).toHaveCount(0);
    await expect(officerPage.getByRole('button', { name: 'Disable' })).toHaveCount(0);
  });

  test('admin cannot disable their own account', async () => {
    const admin = await asAdmin();
    const result = await request('PATCH', `/users/${admin.user.id}/status`, admin, { accountStatus: 'DISABLED' });
    expect(result.status).toBe(400);
  });
});
