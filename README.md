# PayJoint

PayJoint is a local-first invoice and receipt studio with Supabase email-link authentication and verified Paystack Premium payments.

## Project layout

- `frontend/` contains the browser app (`index.html`, `styles.css`, and `app.js`).
- `backend/` contains the Node server, API tests, private environment configuration, and SQLite data.

The backend serves the frontend, so both parts run from the same local origin.
The browser loads the pinned Supabase JavaScript client from esm.sh, so it needs an internet connection.

## Run locally

1. Install Node.js 22.5 or later.
2. Open a terminal in the `backend/` folder and run `npm install`.
3. If `backend/.env` does not exist, copy `backend/.env.example` to `backend/.env`.
4. Configure Supabase as described below.
5. Add a Paystack **test** secret key to `PAYSTACK_SECRET_KEY` only if you want to test Premium checkout.
6. From `backend/`, run `npm start` and open `http://localhost:3000`. Do not open the HTML file directly with `file://`; the app's API requires the server.

Supabase sends the one-time email code and maintains the browser session. The backend verifies the Supabase access token before returning account or payment data.

## Dashboard and document history

The workspace dashboard summarizes saved invoice totals, recorded payments, and overdue balances. Use the document-history search and filters to find saved invoices and receipts. Select **Preview document** to open a full-page live preview; **Back to editing** returns to the workspace without discarding changes. Add a customer's email to an overdue invoice to prepare a payment reminder; clicking **Draft reminder** opens a prefilled message in your email app and does not send it automatically. Business logos and document palettes are already customizable in the business and style panels.

## Configure Supabase email sign-in

1. Create a Supabase project and open **Project Settings → API**.
2. Copy the project URL to `SUPABASE_URL` in `backend/.env`.
3. Copy the project's **publishable key** to `SUPABASE_PUBLISHABLE_KEY`. A legacy anon key is also accepted. Never use a `service_role` key here.
4. In **Authentication → URL Configuration**, set the Site URL to `http://localhost:3000` and add `http://localhost:3000/**` to the allowed redirect URLs.
5. In **Authentication → Providers → Email**, make sure email sign-in is enabled.
6. In **Authentication → Sign In / Providers → Email**, set **Email OTP length** to `7`. In **Authentication → Email Templates → Magic Link or OTP**, set the message body to only:

   ```
   {{ .Token }}
   ```

   When **Confirm email** is enabled for new accounts, set the **Confirm sign up** template body to only `{{ .Token }}` too. Remove `{{ .ConfirmationURL }}` from both templates to send no clickable link or extra body text. PayJoint accepts exactly seven digits.
7. Restart `npm start`. The terminal should report `Supabase authentication: configured.` Submit an email in PayJoint and check the inbox and spam folder.

Supabase's default email sender is restricted to project team addresses and is rate-limited. To send links to arbitrary users, configure a custom SMTP provider in **Supabase → Authentication → SMTP Settings**. See [Supabase's SMTP guide](https://supabase.com/docs/guides/auth/auth-smtp).

## Paystack setup

Premium plans are defined in `server.js`. The server initializes the transaction, sends the customer to Paystack, verifies the completed transaction with Paystack, and only then adds credits and extends Premium access by one calendar month. Credits remain in the account after Premium access expires.

For deployment, set `PUBLIC_BASE_URL` to the public HTTPS origin and configure the Paystack webhook to `https://your-domain/api/payments/webhook`. Keep `backend/.env` private; never put `PAYSTACK_SECRET_KEY` or SMTP credentials in browser JavaScript or commit them. Use a persistent disk for `DATABASE_PATH`.

The app's invoice, business, and document data remains in browser storage. Supabase manages account identity and sessions. PayJoint stores payment and credit balances in `backend/data/payjoint.db`.
