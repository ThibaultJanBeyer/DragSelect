# License worker

Cloudflare Worker behind the "Purchase Now" buttons on [dragselect.com/licenses](https://dragselect.com/licenses).
Stripe calls it after a paid checkout; it derives a license key (a UUID) from the
Checkout Session id, stores it on the Stripe payment (`metadata.license_key`) and
emails it to the buyer through Resend, with the owner in BCC.

There is no database. The same checkout always gives the same key, so a retried
webhook is harmless. To look a key up later: search for it in the Stripe dashboard,
or in the owner's mailbox.

## Setup (once)

1. **Resend**: verify the `dragselect.com` domain (DNS records) and create an API
   key. Without a verified domain Resend only delivers to your own address.
2. **Deploy**: `yarn deploy` in this folder. Note the `*.workers.dev` URL.
3. **Stripe**: `STRIPE_SECRET_KEY=sk_… node scripts/setup-stripe.js <worker-url>`
   creates the two products, their prices, one Payment Link each (automatic tax
   off) and the webhook endpoint. It prints the Payment Link URLs for the website
   and the webhook's signing secret.
4. **Secrets**, each with `npx wrangler secret put <NAME>`:
   - `STRIPE_WEBHOOK_SECRET`: the signing secret from step 3 (`whsec_…`)
   - `STRIPE_SECRET_KEY`: for live mode a restricted key (Developers → API keys)
     with Checkout Sessions: Read and PaymentIntents: Write
   - `RESEND_API_KEY`
   - `LICENSE_SECRET`: any long random string, e.g. `openssl rand -hex 32`.
     Never change it, or old checkouts would derive different keys.
5. Optional: put the two Payment Link ids (`plink_…`) in `PAYMENT_LINK_IDS` in
   [wrangler.toml](wrangler.toml) and deploy again, so that other products sold
   on the same Stripe account do not trigger a license email.

A Stripe sandbox and live mode share nothing: steps 3 and 4 are done once for
each, with that mode's keys. In a sandbox, pay with card `4242 4242 4242 4242`.

## Develop

- `yarn test`: unit tests (Node's test runner, Stripe and Resend are mocked)
- `npx wrangler tail`: live logs of the deployed worker
- A failed delivery answers 500, Stripe then retries for up to three days and
  lists the failure under Developers → Webhooks.
