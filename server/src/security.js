import crypto from 'crypto';

/**
 * Production security helpers — rate limits, CORS, headers, signup policy.
 */

export function isProduction() {
  return process.env.NODE_ENV === 'production' || process.env.VERCEL === '1';
}

/** Public sign-up by default. Set SIGNUP_MODE=invite_only to restrict to Admin invites. */
export function inviteOnlySignup() {
  const mode = String(process.env.SIGNUP_MODE || 'open').toLowerCase();
  return mode === 'invite_only';
}

export function cronAuthRequired() {
  if (process.env.CRON_REQUIRE_SECRET === 'false') return false;
  return isProduction();
}

export function assertCronAuthorized(req, res) {
  const secret = process.env.CRON_SECRET || '';
  if (!secret && cronAuthRequired()) {
    res.status(503).json({ error: 'CRON_SECRET must be set in production' });
    return false;
  }
  if (!secret) return true;
  const authz = req.headers.authorization || '';
  if (authz !== `Bearer ${secret}`) {
    res.status(401).json({ error: 'Unauthorized' });
    return false;
  }
  return true;
}

export function resolveCorsOrigin() {
  const raw = process.env.FRONTEND_URL || process.env.CORS_ORIGIN || '';
  const origins = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (origins.length === 0) {
    return isProduction() ? false : true;
  }
  return origins;
}

export function inboundWebhookAuthorized(req) {
  const secret = process.env.INBOUND_WEBHOOK_SECRET || '';
  if (!secret) {
    return !isProduction();
  }
  const header = req.headers['x-revsy-webhook-secret'] || req.headers['x-webhook-secret'] || '';
  return String(header) === secret;
}

export function validatePassword(password) {
  const p = String(password || '');
  if (p.length < 10) return 'Password must be at least 10 characters';
  if (p.length > 128) return 'Password is too long';
  return null;
}

export function sanitizeShortText(value, max = 500) {
  if (value == null) return '';
  return String(value).replace(/\0/g, '').trim().slice(0, max);
}

function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

let warnedOpenWebhook = false;

/**
 * Authenticate WhatsApp/BSP webhooks so nobody can inject fake customer replies.
 * - Meta Cloud API: set WHATSAPP_APP_SECRET; requests must carry a valid X-Hub-Signature-256.
 * - AiSensy / SMSwala / other BSPs: set WEBHOOK_SECRET and configure the webhook URL as
 *   https://YOUR_DOMAIN/api/webhooks/aisensy?secret=<WEBHOOK_SECRET> (or send X-Webhook-Secret).
 * If neither secret is configured the webhook stays open (with a warning) so existing setups keep working.
 */
export function webhookAuthorized(req) {
  const appSecret = String(process.env.WHATSAPP_APP_SECRET || '').trim();
  const sharedSecret = String(process.env.WEBHOOK_SECRET || process.env.AISENSY_WEBHOOK_SECRET || '').trim();

  const sigHeader = String(req.headers['x-hub-signature-256'] || '');
  if (appSecret && sigHeader.startsWith('sha256=') && req.rawBody) {
    const expected = 'sha256=' + crypto.createHmac('sha256', appSecret).update(req.rawBody).digest('hex');
    if (safeEqual(sigHeader, expected)) return true;
  }
  if (sharedSecret) {
    const provided = req.query?.secret || req.headers['x-webhook-secret'] || req.headers['x-revsy-webhook-secret'] || '';
    if (provided && safeEqual(provided, sharedSecret)) return true;
  }
  if (!appSecret && !sharedSecret) {
    if (isProduction() && !warnedOpenWebhook) {
      warnedOpenWebhook = true;
      console.warn('[revsy] WhatsApp webhooks are unauthenticated. Set WHATSAPP_APP_SECRET and/or WEBHOOK_SECRET.');
    }
    return true;
  }
  return false;
}

/** Meta Cloud payloads say which business number received the message. */
export function extractPhoneNumberIds(payload) {
  const ids = new Set();
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (node.metadata?.phone_number_id) ids.add(String(node.metadata.phone_number_id));
    for (const key of ['entry', 'changes', 'value']) if (node[key]) walk(node[key]);
  };
  walk(payload);
  return [...ids];
}
