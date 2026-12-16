# Revsy — more Google reviews for local businesses

Revsy helps restaurants, gyms and other local businesses get more Google reviews and catch
unhappy customers before they post publicly.

- **WhatsApp review requests.** Add a customer (or import a CSV from your billing software) and they
  get a friendly WhatsApp with your Google review link after a delay you choose.
- **Table QR code.** Print a poster for tables, the counter or the bill folder. Customers scan, rate their
  visit and go to Google, and unhappy customers can also send the owner a private note. No WhatsApp costs.
- **Private complaints inbox.** Complaints from WhatsApp replies and the QR page land in one place,
  grouped by AI into recurring issues ("slow service", "cold food"…).
- **Google review sync and auto-replies.** Connect Google Business Profile to pull in reviews, auto-thank
  4★+ reviewers and acknowledge negative ones.
- **Analytics.** Requests sent, reviews received, conversion, sentiment trend and day-of-week patterns.

Built-in safety for the business's reputation:

- Never messages customers between **9pm and 9am** (IST by default).
- Won't message the same number twice within **30 days** (owner can override).
- Customers who reply **STOP** are unsubscribed and can never be re-added.
- Indian numbers are normalised automatically (`098765 43210` → `+919876543210`); invalid numbers are rejected.
- Unhappy customers are always shown the Google link too. Google's policy prohibits "review gating".

## Stack

- **Frontend:** React 18 + Vite (`client/`)
- **Backend:** Node + Express (`server/`), deployed as a Vercel serverless function (`api/index.js`)
- **Database:** Supabase Postgres (`supabase/migrations/`)
- **Integrations:** Meta WhatsApp Cloud API / AiSensy / SMSwala, Google Business Profile, Gemini or Groq for AI insights

## Run locally

```bash
npm install
cp server/.env.example server/.env   # fill in Supabase keys at minimum
npm run dev                          # API on :4000, client on :5173
```

To click through the UI without any external services (in-memory database, sample data):

```bash
npm run dev:fake   # http://localhost:4100 — open /r/biz_smash for the QR page
```

## Tests

```bash
npm test                 # unit tests + end-to-end route tests (no network or DB needed)
npm run security:audit   # static security checks
```

## Deploying (Vercel + Supabase)

1. Apply every file in `supabase/migrations/` to your Supabase project, in order.
2. Set the env vars from `server/.env.example` in Vercel. In production you must set `CRON_SECRET`,
   `FRONTEND_URL`, and `WHATSAPP_APP_SECRET` and/or `WEBHOOK_SECRET`.
3. **Send queue:** Vercel functions have no background worker, and Hobby-plan crons run once a day. The
   `.github/workflows/process-sends.yml` workflow triggers the queue every 10 minutes; add the
   `REVSY_URL` and `CRON_SECRET` repository secrets in GitHub to enable it.
4. Webhook URLs for your WhatsApp provider:
   - Meta Cloud API: `https://YOUR_DOMAIN/api/webhooks/whatsapp` (verify token = `WHATSAPP_WEBHOOK_VERIFY_TOKEN`)
   - AiSensy / SMSwala: `https://YOUR_DOMAIN/api/webhooks/aisensy?secret=WEBHOOK_SECRET`

See `docs/SECURITY.md` for the security model.

## Onboarding a business

1. The owner signs up (or you invite them in **Admin → Invites** when `SIGNUP_MODE=invite_only`).
2. They complete their profile, connect Google Business Profile and their WhatsApp provider.
3. You approve them in **Admin**. Until then they can explore, but can't message customers, and their QR page is offline.

## Project layout

```
api/                  Vercel entry point
client/src/pages/     Landing, Dashboard, Customers, Reviews, Analytics, Settings, Admin, PublicReview (QR page)
server/src/
  routes.js           API routes
  queue.js            WhatsApp send queue (quiet hours, atomic claim, retries)
  inbound.js          Customer replies: feedback capture, STOP opt-out
  whatsapp.js         Meta / AiSensy / SMSwala senders
  phone.js            Phone normalisation, opt-out keywords, quiet hours
  google.js, ai.js    Google Business Profile sync, AI clustering
supabase/migrations/  Database schema
```
