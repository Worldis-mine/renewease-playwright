import { asAdmin, call, request } from './api';
import { BASE_URL, OFFICER } from './config';

/** Runs once before all tests: checks the app is up and creates the Billing Officer account. */
export default async function globalSetup() {
  try {
    await fetch(BASE_URL);
  } catch {
    throw new Error(`The test app is not running on ${BASE_URL}. Start it first with: npm run app:start`);
  }

  const existing = await request('POST', '/auth/login', undefined, { ...OFFICER, selectedRole: 'BILLING_OFFICER' });
  if (existing.status === 200) return;

  const admin = await asAdmin();
  const officer = await call('POST', '/users/billing-officers', admin, {
    fullName: 'Test Officer',
    username: OFFICER.username,
    email: 'officer@e2e.test',
    password: OFFICER.password,
    confirmPassword: OFFICER.password,
    temporaryPassword: OFFICER.password,
  });
  await call('PATCH', `/users/${officer.id}/status`, admin, { accountStatus: 'ACTIVE' });
}
