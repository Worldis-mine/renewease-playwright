import { Page } from '@playwright/test';
import { asAdmin, asOfficer, createCustomer, createPolicy, Customer, request, runDailyCheck, uniqueNumber } from '../support/api';
import { daysFromToday, money } from '../support/dates';
import { query } from '../support/db';
import { expect, status, test } from '../support/test';

const newPolicyNumber = () => `POL-2026-${uniqueNumber()}`;

type Form = { policyNumber: string; premium: string; frequency: string; months: string; start: string; renewal: string };

async function fillPolicyForm(page: Page, customer: Customer, changes: Partial<Form> = {}, productId = 1) {
  const form: Form = {
    policyNumber: newPolicyNumber(),
    premium: '120000',
    frequency: 'MONTHLY',
    months: '12',
    start: daysFromToday(-10),
    renewal: daysFromToday(20),
    ...changes,
  };
  await page.goto('/policies/new');
  await page.getByLabel('Policy Number *').fill(form.policyNumber);
  await page.getByPlaceholder('Filter customers by name or email...').fill(customer.email);
  const choice = page.locator('#customerId');
  await expect(choice.locator('option')).toHaveCount(2); // "Select a customer..." and this one
  await choice.selectOption(String(customer.id));
  await page.locator('#productId').selectOption(String(productId));
  await page.locator('#premiumAmount').fill(form.premium);
  await page.locator('#paymentFrequency').selectOption(form.frequency);
  await page.locator('#durationMonths').fill(form.months);
  await page.locator('#startDate').fill(form.start);
  await page.locator('#renewalDate').fill(form.renewal);
  await page.getByRole('button', { name: 'Create Policy' }).click();
  return form;
}

test.describe('Policies: create and edit', () => {
  for (const [frequency, installment] of [
    ['MONTHLY', 10000],
    ['QUARTERLY', 30000],
    ['HALF_YEARLY', 60000],
    ['YEARLY', 120000],
  ] as const) {
    test(`officer creates a ${frequency} policy and admin makes its first invoice`, async ({ officerPage, adminPage, customer }) => {
      const form = await fillPolicyForm(officerPage, customer, { frequency });
      await expect(officerPage.getByRole('heading', { name: form.policyNumber })).toBeVisible();
      await expect(status(officerPage)).toHaveText('ACTIVE');

      await adminPage.goto(new URL(officerPage.url()).pathname);
      await adminPage.getByRole('button', { name: 'Generate Current Cycle Invoice' }).click();
      await expect(adminPage.getByText(/Invoice INV-\S+ generated/)).toBeVisible();
      await adminPage.goto('/invoices');
      await adminPage.getByPlaceholder(/^Search invoice/).fill(form.policyNumber);
      await expect(adminPage.getByRole('row').filter({ hasText: form.policyNumber })).toContainText(money(installment));
    });
  }

  test('installments that do not divide evenly add up to the premium', async ({ officerPage: page, customer }) => {
    await fillPolicyForm(page, customer, { premium: '100000', months: '36', frequency: 'MONTHLY' });
    await expect(status(page)).toHaveText('ACTIVE');
    const id = page.url().split('/').pop();
    const { data } = await request('GET', `/policies/${id}/installments`, await asAdmin());
    expect(data).toHaveLength(36);
    const total = data.reduce((sum: number, i: any) => sum + Math.round(i.scheduledAmount * 100), 0);
    expect(total).toBe(100000 * 100);
  });

  test('officer edits a policy', async ({ officerPage: page, customer }) => {
    await fillPolicyForm(page, customer);
    await page.getByRole('link', { name: 'Edit Policy' }).click();
    await page.locator('#premiumAmount').fill('240000');
    await page.getByRole('button', { name: 'Update Policy' }).click();
    await expect(page.getByText(money(240000)).first()).toBeVisible();
    const installments = page.getByRole('row', { name: /^#\d+/ });
    await expect(installments).toHaveCount(12);
    for (const row of await installments.all()) await expect(row).toContainText(money(20000));
  });

  test('changing the frequency or date rebuilds the installments', async ({ officerPage: page, customer }) => {
    await fillPolicyForm(page, customer);
    await page.getByRole('link', { name: 'Edit Policy' }).click();
    await page.locator('#paymentFrequency').selectOption('QUARTERLY');
    await page.locator('#renewalDate').fill('2027-03-15');
    await page.getByRole('button', { name: 'Update Policy' }).click();
    const installments = page.getByRole('row', { name: /^#\d+/ });
    await expect(installments).toHaveCount(4);
    await expect(installments.first()).toContainText('15 Mar 2027');
    await expect(installments.first()).toContainText(money(30000));
  });

  test('the premium cannot be changed after the first invoice, other details can', async ({ officerPage: page, customer }) => {
    const policy = await createPolicy(customer);
    await page.goto(`/policies/${policy.id}/edit`);
    await page.locator('#premiumAmount').fill('240000');
    await page.getByRole('button', { name: 'Update Policy' }).click();
    await expect(page.getByText(/cannot be changed after the first invoice/)).toBeVisible();

    await page.locator('#premiumAmount').fill('120000');
    await page.locator('#productId').selectOption('6');
    await page.getByRole('button', { name: 'Update Policy' }).click();
    await expect(page.getByText('Pet Insurance Policy').first()).toBeVisible();
    await expect(page.getByRole('row', { name: /^#\d+/ })).toHaveCount(12);
  });

  test('the same policy number cannot be used twice', async ({ officerPage: page, customer }) => {
    const { policyNumber } = await createPolicy(customer);
    await fillPolicyForm(page, customer, { policyNumber });
    await expect(page.getByText(`Policy number '${policyNumber}' already exists.`)).toBeVisible();
  });

  test('wrong values are refused with a clear message', async ({ officerPage: page, customer }) => {
    await fillPolicyForm(page, customer, { renewal: daysFromToday(-11) });
    await expect(page.getByText('Renewal date must be strictly after start date.')).toBeVisible();
    await fillPolicyForm(page, customer, { frequency: 'QUARTERLY', months: '13' });
    await expect(page.getByText(/must be a positive multiple of QUARTERLY/)).toBeVisible();
  });

  test('a lapsed policy cannot be made active by editing it', async ({ customer }) => {
    const policy = await createPolicy(customer, -31);
    await runDailyCheck();
    const result = await request('PUT', `/policies/${policy.id}`, await asOfficer(), {
      productId: 1,
      premiumAmount: 120000,
      paymentFrequency: 'MONTHLY',
      durationMonths: 12,
      startDate: daysFromToday(-200),
      renewalDate: daysFromToday(30),
      status: 'ACTIVE',
    });
    expect(result.status).toBe(400);
  });

  test('customer sees only their own policies and cannot create one', async ({ customerPage: page, customer }) => {
    const mine = await createPolicy(customer);
    const other = await createPolicy(await createCustomer());
    await page.goto('/policies');
    await expect(page.getByText(mine.policyNumber)).toBeVisible();
    await expect(page.getByText(other.policyNumber)).toHaveCount(0);
    await page.goto('/policies/new');
    await expect(page).toHaveURL('/unauthorized');
    expect((await request('GET', `/policies/${other.id}`, customer)).status).toBe(403);
    expect((await request('POST', '/policies', customer, {})).status).toBeGreaterThanOrEqual(400);
  });

  test('search finds a policy by number and filters by status', async ({ officerPage: page, customer }) => {
    const { policyNumber } = await createPolicy(customer);
    await page.goto('/policies');
    await page.getByPlaceholder('Search policy #, customer, email...').fill(policyNumber);
    await expect(page.getByRole('row')).toHaveCount(2); // heading and this policy
    await page.locator('select').last().selectOption('LAPSED');
    await expect(page.getByText(policyNumber)).toHaveCount(0);
  });
});

test.describe('Policies: CSV import', () => {
  const HEADER = 'policyNumber,customerEmail,policyType,premiumAmount,paymentFrequency,durationMonths,startDate,renewalDate';

  async function upload(page: Page, lines: string[], name = 'policies.csv') {
    await page.goto('/policies/upload');
    await page.getByLabel('Select CSV File *').setInputFiles({ name, mimeType: 'text/csv', buffer: Buffer.from(lines.join('\n')) });
    await page.getByRole('button', { name: 'Upload & Import Policies' }).click();
  }

  const summary = (page: Page, label: string) => page.getByText(label, { exact: true }).locator('xpath=..');

  test('good rows are imported and bad rows are explained', async ({ officerPage: page, customer }) => {
    const [a, b] = [newPolicyNumber(), newPolicyNumber()];
    const dates = '12,2026-01-01,2027-01-01';
    await upload(page, [
      HEADER,
      `${a},${customer.email},Life Insurance Policy,12000.00,YEARLY,${dates}`,
      `${b},${customer.email},PET_INSURANCE,12000.00,HALF_YEARLY,${dates}`,
      `${a},${customer.email},Life Insurance Policy,12000.00,YEARLY,${dates}`,
      `${newPolicyNumber()},nobody@e2e.test,Life Insurance Policy,12000.00,YEARLY,${dates}`,
      `${newPolicyNumber()},${customer.email},Car Insurance,12000.00,YEARLY,${dates}`,
      `${newPolicyNumber()},${customer.email},Life Insurance Policy,-5,YEARLY,${dates}`,
      `${newPolicyNumber()},${customer.email},Life Insurance Policy,12000.00,WEEKLY,${dates}`,
      `${newPolicyNumber()},${customer.email},Life Insurance Policy,12000.00,YEARLY,12,01/01/2026,2027-01-01`,
      `BAD-1,${customer.email},Life Insurance Policy,12000.00,YEARLY,${dates}`,
    ]);
    await expect(summary(page, 'Total Rows')).toContainText('9');
    await expect(summary(page, 'Imported Successfully')).toContainText('2');
    await expect(summary(page, 'Failed Rows')).toContainText('7');
    for (const reason of [
      'Duplicate policy number within the uploaded CSV file',
      "'nobody@e2e.test' is not registered",
      "Unsupported policy type 'Car Insurance'",
      'premiumAmount must be greater than zero',
      "Invalid paymentFrequency 'WEEKLY'",
      "Invalid startDate '01/01/2026'",
      "Invalid policyNumber 'BAD-1'",
    ]) {
      await expect(page.getByText(reason)).toBeVisible();
    }
    const { data } = await request('GET', '/policies', customer);
    expect(data.content.map((p: any) => p.policyNumber).sort()).toEqual([a, b].sort());
  });

  // The form and the CSV must give the same policy: same details, installments, audit entry and first invoice
  for (const [frequency, months, premium, productId, type] of [
    ['MONTHLY', 12, '120000', 1, 'Life Insurance Policy'],
    ['MONTHLY', 36, '100000', 2, 'Accidental Death & Dismemberment (AD&D) Policy'],
    ['QUARTERLY', 24, '99999.99', 3, 'HOSPITAL_ACCIDENT'],
    ['HALF_YEARLY', 18, '50000.50', 6, 'Pet Insurance Policy'],
    ['YEARLY', 60, '1000000', 7, 'cyber insurance policy'],
  ] as const) {
    test(`same result as the form: ${frequency}, ${months} months`, async ({ officerPage: page, customer }) => {
      const admin = await asAdmin();
      const form = await fillPolicyForm(page, customer, { frequency, months: String(months), premium }, productId);
      await expect(page.getByRole('heading', { name: form.policyNumber })).toBeVisible();
      const formId = Number(page.url().split('/').pop());

      const number = newPolicyNumber();
      await upload(page, [HEADER, [number, customer.email, type, premium, frequency, months, form.start, form.renewal].join(',')]);
      await expect(summary(page, 'Imported Successfully')).toContainText('1');
      const csvId = (await request('GET', `/policies?search=${number}`, admin)).data.content[0].id;

      // Everything except the things that are always different for two policies
      const everything = async (id: number) => {
        const policy = (await request('GET', `/policies/${id}`, admin)).data;
        const installments = (await request('GET', `/policies/${id}/installments`, admin)).data;
        const [audit] = await query(
          "SELECT action, performed_by, new_value FROM audit_logs WHERE entity_name = 'POLICY' AND entity_id = $1",
          [id]
        );
        audit.new_value = JSON.parse(audit.new_value); // so 50000.50 equals 50000.5
        const invoice = (await request('POST', '/invoices/generate', admin, { policyId: id })).data;
        const text = JSON.stringify({ policy, installments, audit, invoice }, (key, value) =>
          /^(id|.*Id|.*At|invoiceNumber)$/.test(key) && !['customerId', 'productId'].includes(key) ? undefined : value
        );
        return JSON.parse(text.replaceAll(policy.policyNumber, 'POLICY'));
      };
      const fromCsv = await everything(csvId);
      expect(fromCsv).toEqual(await everything(formId));
      expect(fromCsv.policy).toMatchObject({ durationMonths: months, paymentFrequency: frequency, customerId: customer.id, productId });
      expect(fromCsv.installments).toHaveLength(months / { MONTHLY: 1, QUARTERLY: 3, HALF_YEARLY: 6, YEARLY: 12 }[frequency]);
      expect(fromCsv.audit.action).toBe('POLICY_CREATED');
    });
  }

  test('the same wrong details are refused by the form and by the CSV', async ({ officerPage: page, customer }) => {
    const good = { policyNumber: '', premiumAmount: '12000', paymentFrequency: 'YEARLY', durationMonths: '12', startDate: '2026-01-01', renewalDate: '2027-01-01' };
    const wrong: Partial<typeof good>[] = [
      { policyNumber: 'BAD-1' },
      { policyNumber: ' ' },
      { premiumAmount: '0' },
      { premiumAmount: '10.555' },
      { premiumAmount: '99999999999' },
      { premiumAmount: '' },
      { paymentFrequency: 'WEEKLY' },
      { paymentFrequency: '' },
      { durationMonths: '0' },
      { durationMonths: '10' },
      { durationMonths: '372' },
      { durationMonths: 'abc' },
      { startDate: '' },
      { renewalDate: '' },
      { startDate: '2026-02-30' },
      { renewalDate: '2026-01-01' },
    ];
    const rows = wrong.map((change) => ({ ...good, policyNumber: newPolicyNumber(), ...change }));
    for (const row of rows) {
      const { status } = await request('POST', '/policies', await asOfficer(), { ...row, customerId: customer.id, productId: 1 });
      expect(status, JSON.stringify(row)).toBe(400);
    }
    // The form always asks for the duration, so an empty one is refused here too
    rows.push({ ...good, policyNumber: newPolicyNumber(), durationMonths: '' });
    await upload(page, [
      HEADER,
      ...rows.map((r) => [r.policyNumber, customer.email, 'LIFE_INSURANCE', r.premiumAmount, r.paymentFrequency, r.durationMonths, r.startDate, r.renewalDate].join(',')),
    ]);
    await expect(summary(page, 'Failed Rows')).toContainText(String(rows.length));
    await expect(summary(page, 'Imported Successfully')).toContainText('0');
    await expect(page.getByText('durationMonths cannot exceed 360 months')).toBeVisible();
    await expect(page.getByText("Missing required value for 'durationMonths'")).toBeVisible();
    expect((await request('GET', '/policies', customer)).data.content).toHaveLength(0);
  });

  test('a file without the duration column is refused', async ({ officerPage: page, customer }) => {
    await upload(page, [HEADER.replace('durationMonths,', ''), `${newPolicyNumber()},${customer.email},PET_INSURANCE,12000,YEARLY,2026-01-01,2027-01-01`]);
    await expect(page.getByText(/Missing required CSV columns: durationMonths/)).toBeVisible();
  });

  test('a broken file is refused and nothing is imported', async ({ officerPage: page, customer }) => {
    const row = () => `${newPolicyNumber()},${customer.email},PET_INSURANCE,12000,YEARLY,12,2026-01-01,2027-01-01`;
    await upload(page, [HEADER, row(), `"${row()}`]);
    await expect(page.getByText(/Unable to parse CSV file/)).toBeVisible();
    expect((await request('GET', '/policies', customer)).data.content).toHaveLength(0);
  });

  test('a missing column is reported', async ({ officerPage: page }) => {
    await upload(page, ['policyNumber,customerEmail', 'POL-2026-1001,a@e2e.test']);
    await expect(page.getByText(/Missing required CSV columns: policyType/)).toBeVisible();
  });

  test('an empty file and a file of another type are refused', async ({ officerPage: page }) => {
    for (const [lines, name] of [[[''], 'empty.csv'], [['hello'], 'photo.png']] as const) {
      await upload(page, [...lines], name);
      await expect(page.locator('.bg-rose-50').first()).toBeVisible();
      await expect(page.getByText('Import Summary')).toHaveCount(0);
    }
  });

  test('no file chosen', async ({ officerPage: page }) => {
    await page.goto('/policies/upload');
    await page.getByRole('button', { name: 'Upload & Import Policies' }).click();
    await expect(page.getByText('Please select a .csv file to upload.')).toBeVisible();
  });

  test('the template from the page can be imported', async ({ officerPage: page, customer }) => {
    await page.goto('/policies/upload');
    const downloading = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download CSV Template' }).click();
    const stream = await (await downloading).createReadStream();
    let template = '';
    for await (const chunk of stream) template += chunk;
    const number = newPolicyNumber();
    await upload(page, template.replace('customer@example.com', customer.email).replace(/POL-\d+-\d+/, number).split('\n'));
    await expect(summary(page, 'Imported Successfully')).toContainText('1');
  });
});
