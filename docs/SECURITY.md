# Revsy security

## Sign-up mode

**Public sign-up is the default** (`SIGNUP_MODE=open` or unset). Set `SIGNUP_MODE=invite_only` on Vercel only if you want to block registration without an Admin invite.

## Environment variables (Vercel + local)

| Variable | Purpose |
|----------|---------|
| `SUPABASE_SERVICE_ROLE_KEY` | Server only — never expose to client |
| `CRON_SECRET` | **Required in production** — Vercel Cron sends `Authorization: Bearer …` |
| `FRONTEND_URL` | Production origin for CORS (e.g. `https://revsy-three.vercel.app`) |
| `WHATSAPP_WEBHOOK_VERIFY_TOKEN` | **Required in production** for Meta webhook verification |
| `INBOUND_WEBHOOK_SECRET` | Required in production for `POST /api/webhooks/inbound` |
| `WHATSAPP_APP_SECRET` | Meta app secret — verifies `X-Hub-Signature-256` on `/api/webhooks/whatsapp` |
| `WEBHOOK_SECRET` | Shared secret for AiSensy/SMSwala webhooks: append `?secret=…` to the webhook URL |
| `SIGNUP_MODE` | `invite_only` (default in prod) or `open` |

Copy `server/.env.example` → `server/.env` locally. **Never commit `.env`.**

If keys ever appeared in chat, logs, or screenshots: **rotate** Google OAuth secret, Groq/Gemini keys, Supabase service role, cron secret, and admin password.

## What we hardened in code

- Rate limits on auth, signup, webhooks, and general API
- Security headers (HSTS in production, `X-Frame-Options`, etc.)
- CORS restricted to `FRONTEND_URL` in production
- Cron jobs reject missing `CRON_SECRET` in production
- WhatsApp verify token required in production
- Dev-only `/api/webhooks/inbound` unless `INBOUND_WEBHOOK_SECRET` is set
- `POST /api/reset-db` disabled in production
- Password minimum length (10) on email signup
- Supabase RLS on `review_reply_audit`
- WhatsApp webhooks verify the Meta signature / shared secret when configured (open with a warning otherwise — configure them!)
- Inbound replies are matched to the business whose WhatsApp number received them (no cross-business mix-ups)
- Google Business connect uses a signed, expiring OAuth `state`; session tokens never appear in URLs
- Pending-send retries are scoped to the owner's business
- Send queue claims each message atomically, so overlapping cron/dashboard runs can't double-send
- Customers who reply STOP are never messaged again; repeat messages to the same number are blocked for 30 days

## Checks to run

```bash
npm run security:audit
```

### gstack (Cursor / Claude Code)

Install once on your machine (Git Bash or WSL on Windows):

```bash
git clone --single-branch --depth 1 https://github.com/garrytan/gstack.git ~/.claude/skills/gstack
cd ~/.claude/skills/gstack && ./setup --host cursor
```

Then in Cursor, ask the agent to run **gstack `/cso`** for OWASP-style review and **`/review`** before shipping.

Team bootstrap (optional, from repo root):

```bash
~/.claude/skills/gstack/bin/gstack-team-init optional
```

### Strix (dynamic pentest)

Requires Docker + an LLM API key. See [Strix docs](https://docs.strix.ai).

```bash
curl -sSL https://strix.ai/install | bash
export LLM_API_KEY=...
strix --target https://your-revsy-domain
```

Review findings under `strix_runs/`. Do not run aggressive scans against production without consent.

## Admin

- Admin API routes use `adminAuth` (separate session table).
- Create businesses and **email invites** from `/admin` only.
- Use a strong `ADMIN_PASSWORD` in Vercel (not `admin123`).

## CSRF note

The SPA uses **Bearer tokens** in `Authorization`, not cookie sessions — classic CSRF against the API is low risk. Keep tokens in `localStorage` only over HTTPS.
