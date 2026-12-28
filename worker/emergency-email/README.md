# Free emergency-email Worker (#122)

Server-sent emergency email for Panic Support with **no paid service and
no card**: [Cloudflare Workers Free](https://developers.cloudflare.com/workers/platform/limits/)
(100,000 requests/day) + [Brevo Free transactional email](https://www.brevo.com/products/transactional-email/)
(300 emails/day), limits verified 2026-12-28. This removes the FormSubmit
first-send activation problem for signed-in users. FormSubmit / EmailJS /
mailto / WhatsApp / SMS / call remain as fallbacks in the app.

**Status: code ready, not deployed yet.** Until the steps below are done
and `VITE_EMERGENCY_EMAIL_ENDPOINT` is set, the app keeps using the
existing EmailJS/FormSubmit path exactly as before. Issue #122 stays
open until a real test email to the maintainer's own inbox succeeds.

## How it works

1. The signed-in app POSTs `{ contactIds, subject, message, senderName,
   idempotencyKey }` with the user's Firebase ID token. Recipient email
   addresses are never accepted from the client.
2. The Worker verifies the token (RS256, Google securetoken JWKS,
   iss/aud/exp/sub), then reads `users/{uid}/settings/trustedContacts`
   from Firestore with the caller's own token and resolves IDs to the
   saved emails. Unknown IDs are rejected per-contact.
3. Per-user rate limits (5/hour, 10/day) and idempotency use the
   `RATE_LIMIT_KV` KV binding. **KV is required for production** —
   without it the Worker still sends, but abuse damping is off.
4. Each email is sent via Brevo with the verified sender and
   `Reply-To` = the user's verified email. "Sent" means Brevo accepted
   it; inbox delivery is never claimed. Message/recipient/location are
   never logged.

## Setup (maintainer, all free, no card)

Do these in order. **Never paste the Brevo API key into chat, an issue,
a PR, or any file in this repo** — it goes only into the Worker secret.

1. **Brevo account + verified sender**
   - Create a free account at https://www.brevo.com (no card).
   - Verify a sender email you own (Brevo → Senders & IP → Senders →
     add + confirm via the email link). Note: a new Brevo account may
     need sending approval before transactional mail actually leaves;
     that can take some time — do this step first.
   - Create an API key (Brevo → SMTP & API → API Keys). Keep it only
     for step 3.
2. **Cloudflare account + KV**
   - Create a free account at https://dash.cloudflare.com (no card).
   - From this folder: `npx wrangler login`, then
     `npx wrangler kv namespace create RATE_LIMIT_KV`.
   - Uncomment the `[[kv_namespaces]]` block in `wrangler.toml` and
     paste the namespace id it prints.
   - Set `BREVO_SENDER_EMAIL` in `wrangler.toml` to the verified
     sender from step 1.
3. **Secret + deploy**
   - `npx wrangler secret put BREVO_API_KEY` (paste the key at the
     prompt only).
   - `npx wrangler deploy` — note the Worker URL it prints, e.g.
     `https://panic-emergency-email.<your-subdomain>.workers.dev`.
4. **Point the app at it**
   - GitHub repo → Settings → Secrets and variables → Actions →
     Variables: add `VITE_EMERGENCY_EMAIL_ENDPOINT` = the Worker URL.
     (It is a public URL, not a secret.)
   - Pass it into the deploy build: in
     `.github/workflows/firebase-hosting-merge.yml`, under the
     `npm run build` step add
     `env: { VITE_EMERGENCY_EMAIL_ENDPOINT: "${{ vars.VITE_EMERGENCY_EMAIL_ENDPOINT }}" }`
     (this PR could not edit workflow files — GitHub App permission —
     so this one maintainer edit is required, or the variable never
     reaches the build).
   - Add the **exact** Worker host to `connect-src` in `firebase.json`
     (never a `*.workers.dev` wildcard), e.g.
     `https://panic-emergency-email.<your-subdomain>.workers.dev`.
     Without this the browser CSP blocks the call.
   - Merge/deploy the app so the build picks up the variable.
5. **Test safely**
   - Add **your own** email as a trusted contact, sign in, and send a
     test alert to yourself first. Confirm it arrives (check spam),
     `Reply-To` is your account email, and the UI says sent only after
     Brevo confirms. Never test on real contacts.
   - Then test one real trusted contact with their knowledge.
   - Only after that should issue #122 be closed.

## Free-tier limits to remember

- Brevo Free: 300 emails/day across the account; the app's per-user
  caps (5/hour, 10/day) keep one account from eating the quota.
- Workers Free: 100,000 requests/day; KV free tier covers the small
  rate-limit/idempotency records.
- If either free tier is exhausted, sends fail honestly in the UI and
  the FormSubmit/mailto/call fallbacks still work.
