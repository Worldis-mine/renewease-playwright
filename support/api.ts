import { createHmac, randomUUID } from 'crypto';
import { ADMIN, API_URL, CUSTOMER_PASSWORD, OFFICER, RAZORPAY_KEY_SECRET } from './config';
import { daysFromToday } from './dates';

export type Role = 'ADMIN' | 'BILLING_OFFICER' | 'CUSTOMER';
export type Session = { token: string; user: any };
export type Customer = Session & { id: number; fullName: string; username: string; email: string };
export type Policy = { id: number; policyNumber: string; invoiceId: number };

/** Calls the API and returns status + body. Use this when the test expects an error. */
export async function request(method: string, path: string, session?: Session, body?: unknown) {
  const response = await fetch(API_URL + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(session ? { Authorization: `Bearer ${session.token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json: any = await response.json().catch(() => ({}));
  return { status: response.status, message: json.message as string, data: json.data };
}

/** Calls the API and stops the test if it fails. */
export async function call(method: string, path: string, session?: Session, body?: unknown) {
  const result = await request(method, path, session, body);
  if (result.status >= 300) throw new Error(`${method} ${path} -> ${result.status} ${result.message}`);
  return result.data;
}

export const login = (username: string, password: string, selectedRole: Role): Promise<Session> =>
  call('POST', '/auth/login', undefined, { username, password, selectedRole });

let adminSession: Promise<Session> | undefined;
let officerSession: Promise<Session> | undefined;
export const asAdmin = () => (adminSession ??= login(ADMIN.username, ADMIN.password, 'ADMIN'));
export const asOfficer = () => (officerSession ??= login(OFFICER.username, OFFICER.password, 'BILLING_OFFICER'));

let counter = 0;
export const uniqueNumber = () => `${Date.now()}${counter++}`;

/** emailPrefix: "fail-2-" makes the fake mail server refuse the first 2 emails to this customer. */
export async function createCustomer(emailPrefix = ''): Promise<Customer> {
  const n = uniqueNumber();
  const account = { fullName: `Customer ${n}`, username: `cust${n}`, email: `${emailPrefix}cust${n}@e2e.test` };
  await call('POST', '/auth/register', undefined, {
    ...account,
    password: CUSTOMER_PASSWORD,
    confirmPassword: CUSTOMER_PASSWORD,
  });
  const session = await login(account.username, CUSTOMER_PASSWORD, 'CUSTOMER');
  return { ...session, ...account, id: session.user.id };
}

/**
 * Creates a monthly policy (12 x ₹10,000 = ₹1,20,000) and its first invoice.
 * dueInDays: -16 means the payment was due 16 days ago.
 */
export async function createPolicy(customer: Customer, dueInDays = 0, productId = 1): Promise<Policy> {
  const admin = await asAdmin();
  const policyNumber = `POL-2026-${uniqueNumber()}`;
  const { id } = await call('POST', '/policies', admin, {
    policyNumber,
    customerId: customer.id,
    productId,
    premiumAmount: 120000,
    paymentFrequency: 'MONTHLY',
    durationMonths: 12,
    startDate: daysFromToday(-200),
    renewalDate: daysFromToday(dueInDays),
  });
  const invoice = await call('POST', '/invoices/generate', admin, { policyId: id });
  return { id, policyNumber, invoiceId: invoice.id };
}

/** Runs the daily job that adds late fees and marks invoices OVERDUE or LAPSED. */
export const runDailyCheck = async () => call('POST', '/invoices/evaluate-lifecycle', await asAdmin());

export const getInvoice = async (id: number) => call('GET', `/invoices/${id}`, await asAdmin());
export const getPolicy = async (id: number) => call('GET', `/policies/${id}`, await asAdmin());

/** The signature Razorpay sends so the server can trust the payment. */
export const razorpaySignature = (orderId: string, paymentId: string) =>
  createHmac('sha256', RAZORPAY_KEY_SECRET).update(`${orderId}|${paymentId}`).digest('hex');

export const newRazorpayPaymentId = () => `pay_${randomUUID().replaceAll('-', '').slice(0, 14)}`;

/** Pays through the API. The payment still waits for a Billing Officer. Returns the payment id. */
export async function pay(customer: Customer, invoiceId: number, amount: number): Promise<number> {
  const { orderId } = await call('POST', '/payments/razorpay/create-order', customer, { invoiceId, amount });
  const paymentId = newRazorpayPaymentId();
  const payment = await call('POST', '/payments/razorpay/verify', customer, {
    razorpayOrderId: orderId,
    razorpayPaymentId: paymentId,
    razorpaySignature: razorpaySignature(orderId, paymentId),
  });
  return payment.id;
}

export const approvePayment = async (paymentId: number) =>
  call('POST', `/payments/${paymentId}/verify`, await asOfficer());
