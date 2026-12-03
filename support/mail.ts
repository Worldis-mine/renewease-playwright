import { MAILBOX_URL } from './config';

export type Email = { to: string; subject: string; body: string };

/** Emails the app sent to this address. They stay in the fake mail server of the test environment. */
export async function emailsTo(address: string): Promise<Email[]> {
  const response = await fetch(`${MAILBOX_URL}/?to=${encodeURIComponent(address)}`);
  return (await response.json()) as Email[];
}

export async function waitForEmail(address: string, subject: RegExp): Promise<Email> {
  const end = Date.now() + 15_000;
  while (Date.now() < end) {
    const email = (await emailsTo(address)).find((e) => subject.test(e.subject));
    if (email) return email;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`No email for ${address} with a subject like ${subject}`);
}
