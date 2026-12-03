// Dummy values. They only exist in the test copy of the app (see environment/docker-compose.yml).
// The tests always use this local copy, never a real server.
export const BASE_URL = 'http://localhost:15173';
export const API_URL = `${BASE_URL}/api/v1`;
export const DATABASE_URL = 'postgres://postgres:e2e-password@127.0.0.1:15432/renewease_e2e';
export const MAILBOX_URL = 'http://localhost:18025';
export const RAZORPAY_KEY_SECRET = 'e2e-razorpay-key';
export const RAZORPAY_WEBHOOK_SECRET = 'e2e-webhook-key';

export const ADMIN = { username: 'e2eadmin', password: 'Admin-e2e-123' };
export const OFFICER = { username: 'e2eofficer', password: 'Officer-e2e-123' };
export const CUSTOMER_PASSWORD = 'Customer-e2e-123';
