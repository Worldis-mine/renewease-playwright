import { Client } from 'pg';
import { DATABASE_URL } from './config';

export async function query<T = any>(text: string, values: unknown[] = []): Promise<T[]> {
  const client = new Client({ connectionString: DATABASE_URL });
  await client.connect();
  try {
    return (await client.query(text, values)).rows as T[];
  } finally {
    await client.end();
  }
}

/** A test cannot wait two weeks, so it moves a payment into the past. Time is India time. */
export const setPaymentDate = (paymentId: number, date: string, time = '12:00:00') =>
  query('UPDATE payments SET payment_date = $1 WHERE id = $2', [`${date} ${time}+05:30`, paymentId]);
