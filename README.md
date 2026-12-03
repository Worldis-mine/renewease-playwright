# RenewEase Playwright tests

Browser tests for RenewEase. They click through the real app (React, Spring Boot and PostgreSQL) in Google Chrome.

## What you need

- Docker Desktop, running
- Node.js 20 or newer
- Google Chrome
- The `RenewEase` folder next to this folder (or set `RENEWEASE_PATH` to its full path)

## Run the tests

```powershell
npm.cmd install          # first time only
npm.cmd run app:start    # builds and starts the test copy of the app (a few minutes the first time)
npm.cmd test             # runs all tests, about 1-2 minutes
npm.cmd run report       # opens the HTML report
npm.cmd run app:stop     # stops the test copy and deletes its data
```

The commands use `npm.cmd` because Windows PowerShell often blocks plain `npm` ("running scripts is disabled"). On Mac or
Linux, type `npm` and `npx` instead.

Other ways to run:

```powershell
npm.cmd run test:headed              # watch the browser
npm.cmd run test:ui                  # pick tests and step through them
npx.cmd playwright test overdue      # one file only
```

After you change the RenewEase code, run `npm run app:start` again so the tests use the new code.

## What is tested

| File | Tests | Happy path | Edge cases | Negative cases |
|---|---|---|---|---|
| `login.spec.ts` | 16 | Login for all 3 roles, sign out | Email or username, refresh, invalid session | Wrong password, wrong account type, disabled user, pages of other roles, another customer's invoice |
| `payments.spec.ts` | 14 | Full and partial payment, officer check, PDF receipt | Window closed, payment already waiting, ₹1 | Failed payment, fake signature, rejection, wrong amounts, customer verifying, verifying twice |
| `overdue.spec.ts` | 11 | Day 16: OVERDUE and 2% fee, then paid | Day 15, fee only once, part paid, slow officer, the exact second grace ends | No button for other roles, fee left unpaid, paid invoice |
| `lapse.spec.ts` | 11 | Day 31: LAPSED, reinstated, paid, ACTIVE | Day 30, paid but not verified, part paid, lapses again | Only an admin can reinstate, reason needed, no payment or new invoice while lapsed |
| `dashboard.spec.ts` | 12 | Collection rate, overdue amount, due this month, renewals by product, officer verifies | New customer sees zeros, unverified and part payments | Other customers' data, server error, 2 known bugs |

## How it works

- **Separate copy of the app.** `environment/docker-compose.yml` starts it on http://localhost:15173 with its own empty
  database. Your normal app and its data are not touched, and no emails are delivered.
- **Fake Razorpay.** The payment window is replaced by a small one with buttons (success, failure, close, tampered), and
  Razorpay's "create order" API by a small local server. Our own page, API and signature check are real. The tests do not
  check Razorpay itself, so try one payment by hand in Razorpay test mode as well.
- **Moving time.** A test creates a policy that was due 16 or 31 days ago and then runs the daily check. Where it needs an
  older payment or lapse date, it changes that date in the test database.
- **Own data.** Every test creates its own customer. Tests run one at a time because the daily check and the admin
  dashboard cover all customers.
- The passwords in this repository are dummy values for the test copy only.

## Known bugs in the app

Two dashboard tests are marked `test.fail()`. They describe the correct behaviour and count as passed while the bug exists.
When the bug is fixed, Playwright reports "Expected to fail, but passed": then delete the `test.fail()` line.

1. The invoice list on the dashboards shows the status `UNKNOWN` instead of, for example, `DUE`.
2. The same list shows `+₹1.00 late fee` instead of the real fee.

Both are in `frontend/src/components/dashboard/DashboardWidgets.jsx`.
