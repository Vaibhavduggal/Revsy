// End-to-end tests of the real Express routes against an in-memory Supabase stand-in.
// Run: node server/flow-integration.mjs   (no network, no database needed)
import express from 'express';
import { createFakeSupabase } from './test/fake-supabase.mjs';
import { __setDbForTests } from './src/db.js';

process.env.QUIET_HOURS = 'off';
process.env.WEBHOOK_SECRET = 'hook-secret';
process.env.WHATSAPP_APP_SECRET = 'meta-app-secret';
process.env.CRON_SECRET = 'cron-secret';
process.env.GOOGLE_CLIENT_ID = 'cid';
process.env.GOOGLE_CLIENT_SECRET = 'csecret';
process.env.GOOGLE_REDIRECT_URI = 'https://revsy.test/api/auth/google/callback';
process.env.FRONTEND_URL = 'https://revsy.test';

const outbound = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u.includes('graph.facebook.com')) {
    outbound.push({ url: u, body: JSON.parse(opts.body) });
    return new Response(JSON.stringify({ messages: [{ id: 'wamid.x' }] }), { status: 200 });
  }
  if (u.includes('oauth2.googleapis.com')) {
    outbound.push({ url: u, google: true });
    return new Response(JSON.stringify({ access_token: 'g', expires_in: 3600 }), { status: 200 });
  }
  if (u.startsWith('http://127.0.0.1')) return realFetch(url, opts);
  throw new Error(`Unexpected network call in test: ${u}`);
};

const fake = createFakeSupabase();
__setDbForTests(fake);
const { default: router } = await import('./src/routes.js');
const { processDueSends } = await import('./src/queue.js');
const crypto = await import('crypto');

const app = express();
app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));
app.use('/api', router);
const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}/api`;

function business(id, extra = {}) {
  return {
    id, name: `Biz ${id}`, owner_email: `${id}@example.com`, password: 'x:y', is_demo: false,
    google_review_link: `https://g.page/${id}/review`, feedback_link: '', address: '', phone: '', description: '',
    message_template: 'Hi {name}, review {business}: {link}', message_templates: {}, delay_seconds: 1800, demo_mode: false,
    subscription_status: 'trial', created_at: new Date().toISOString(), reviews_received: 0, place_id: '',
    whatsapp_bsp: 'Meta Cloud', whatsapp_api_key: 'k', whatsapp_phone_number_id: `pn_${id}`, whatsapp_status: 'connected',
    google_connected: false, onboarding_completed: true, approval_status: 'approved', category: 'restaurant', category_set: true,
    message_flow_mode: 'single', ...extra,
  };
}
const T = fake.store.tables;
T.businesses = [business('a'), business('b'), business('pending', { approval_status: 'pending_approval' })];
T.sessions = [
  { token: 'tok_a', business_id: 'a', created_at: new Date().toISOString() },
  { token: 'tok_b', business_id: 'b', created_at: new Date().toISOString() },
  { token: 'tok_p', business_id: 'pending', created_at: new Date().toISOString() },
];

async function call(method, path, { token, body, headers = {}, redirect = 'follow' } = {}) {
  const res = await realFetch(base + path, {
    method,
    redirect,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = {};
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { status: res.status, data, headers: res.headers };
}

let failed = 0;
function ok(cond, msg, extra) {
  if (cond) console.log('ok -', msg);
  else { failed += 1; console.log('FAIL -', msg, extra !== undefined ? JSON.stringify(extra) : ''); }
}
const metaPayload = (from, text, phoneNumberId) => ({
  object: 'whatsapp_business_account',
  entry: [{ changes: [{ value: { metadata: { phone_number_id: phoneNumberId }, messages: [{ from, id: `m${Math.random()}`, text: { body: text } }] } }] }],
});
const sign = (obj) => 'sha256=' + crypto.createHmac('sha256', 'meta-app-secret').update(JSON.stringify(obj)).digest('hex');

try {
  // --- Adding customers ---
  let r = await call('POST', '/customers', { token: 'tok_a', body: { name: 'Rahul', phone: '098765 43210' } });
  ok(r.status === 200 && r.data.customer.phone === '+919876543210', 'phone normalised on add', r.data);
  const rahulId = r.data.customer?.id;

  r = await call('POST', '/customers', { token: 'tok_a', body: { name: 'Rahul again', phone: '+91 98765-43210' } });
  ok(r.status === 409 && r.data.code === 'duplicate_recent', 'same number within cooldown is blocked', r.data);

  r = await call('POST', '/customers', { token: 'tok_a', body: { name: 'Typo', phone: '12345' } });
  ok(r.status === 400 && r.data.code === 'invalid_phone', 'invalid phone rejected');

  r = await call('POST', '/customers', { token: 'tok_p', body: { name: 'X', phone: '9876500000' } });
  ok(r.status === 403 && r.data.code === 'not_approved', 'unapproved business cannot message customers');

  r = await call('POST', '/customers/import', { token: 'tok_a', body: { customers: [
    { name: 'Priya', phone: '9812345678' }, { name: 'Priya dup', phone: '+919812345678' }, { name: 'Bad', phone: 'abc' },
  ] } });
  ok(r.data.added === 1 && r.data.skipped === 2, 'import skips duplicates and bad numbers', r.data);

  // --- Sending: no double send under concurrency ---
  ok(T.pending_sends.every((p) => p.scheduled_time > new Date().toISOString()), 'follow-ups scheduled after the delay');
  r = await call('POST', `/customers/${rahulId}/send`, { token: 'tok_a' });
  ok(r.status === 200, 'send now accepted');
  await Promise.all([processDueSends(), processDueSends(), processDueSends()]);
  const toRahul = outbound.filter((o) => o.body?.to === '919876543210');
  ok(toRahul.length === 1, 'concurrent queue runs send exactly once', toRahul.length);
  const rahul = T.customers.find((c) => c.id === rahulId);
  ok(rahul.stage === 'sent' && rahul.wa_delivery_status === 'sent', 'customer marked sent', { stage: rahul.stage });

  // --- Dashboard chart is no longer always zero ---
  r = await call('GET', '/dashboard', { token: 'tok_a' });
  ok(r.data.weekly?.at(-1)?.count >= 1, 'weekly chart counts this week\'s sends', r.data.weekly);

  // --- Webhook authentication ---
  const reply = metaPayload('919876543210', 'Burgers were great but the wait was long', 'pn_a');
  r = await call('POST', '/webhooks/whatsapp', { body: reply });
  ok(r.status === 403, 'unsigned webhook rejected');
  r = await call('POST', '/webhooks/whatsapp', { body: reply, headers: { 'X-Hub-Signature-256': 'sha256=deadbeef' } });
  ok(r.status === 403, 'bad signature rejected');
  r = await call('POST', '/webhooks/whatsapp', { body: reply, headers: { 'X-Hub-Signature-256': sign(reply) } });
  ok(r.status === 200 && r.data.matched === 1, 'signed Meta webhook accepted', r.data);
  const fb = (T.feedback || []).find((f) => f.customer_id === rahulId);
  ok(fb && /wait was long/.test(fb.complaint), 'single-message free-text reply saved as feedback (not "reply 1 or 2")', fb);
  ok(!outbound.some((o) => /reply 1/i.test(o.body?.text?.body || '')), 'no sentiment-gate prompt sent in single mode');

  // --- Cross-business routing by receiving number ---
  T.customers.push({ id: 'cust_b', business_id: 'b', name: 'Shared', phone: '+919811111111', stage: 'sent', wa_step: 'awaiting_sentiment', wa_history: [], created_at: new Date(Date.now() - 1000).toISOString(), last_request_at: new Date(Date.now() - 1000).toISOString() });
  T.customers.push({ id: 'cust_a2', business_id: 'a', name: 'Shared', phone: '+919811111111', stage: 'sent', wa_step: 'awaiting_sentiment', wa_history: [], created_at: new Date().toISOString(), last_request_at: new Date().toISOString() });
  const toB = metaPayload('919811111111', 'Loved it', 'pn_b');
  r = await call('POST', '/webhooks/whatsapp', { body: toB, headers: { 'X-Hub-Signature-256': sign(toB) } });
  ok(T.feedback.some((f) => f.customer_id === 'cust_b') && !T.feedback.some((f) => f.customer_id === 'cust_a2'), 'reply routed to the business whose number received it');

  // --- STOP opt-out ---
  const stop = { from: '919876543210', text: 'STOP' };
  r = await call('POST', '/webhooks/aisensy?secret=hook-secret', { body: stop });
  ok(r.status === 200, 'shared-secret webhook accepted');
  ok(T.customers.find((c) => c.id === rahulId).wa_step === 'opted_out', 'STOP marks customer opted out');
  r = await call('POST', '/customers', { token: 'tok_a', body: { name: 'Rahul', phone: '9876543210', force: true } });
  ok(r.status === 409 && r.data.code === 'opted_out', 'opted-out number can never be re-added, even with force');
  r = await call('POST', `/customers/${rahulId}/send`, { token: 'tok_a' });
  ok(r.status === 409, 'cannot send to opted-out customer');

  // --- Retry is scoped to the owner's business ---
  T.pending_sends.push({ id: 'ps_a_failed', business_id: 'a', customer_id: 'cust_a2', phone: '+919811111111', message: 'm', scheduled_time: new Date().toISOString(), status: 'failed', retry_count: 3 });
  r = await call('POST', '/pending-sends/ps_a_failed/retry', { token: 'tok_b' });
  ok(r.status === 404, 'business B cannot retry business A\'s send');

  // --- Public QR page ---
  r = await call('GET', '/public/b/a');
  ok(r.status === 200 && r.data.name === 'Biz a' && !('ownerEmail' in r.data), 'public page exposes only safe fields', r.data);
  r = await call('GET', '/public/b/pending');
  ok(r.status === 404, 'unapproved business has no public page');
  r = await call('POST', '/public/b/a/feedback', { body: { rating: 2, text: 'Cold fries', phone: '9800000000' } });
  ok(r.status === 200 && r.data.googleReviewLink, 'unhappy QR visitor can still reach Google (no review gating)');
  ok(T.feedback.some((f) => f.business_id === 'a' && f.complaint === 'Cold fries' && f.type === 'complaint'), 'QR complaint saved privately');
  r = await call('POST', '/public/b/a/feedback', { body: { rating: 9 } });
  ok(r.status === 400, 'rating validated');

  // --- Google connect OAuth state must be signed ---
  const before = outbound.filter((o) => o.google).length;
  r = await call('GET', '/auth/google/callback?code=abc&state=b', { redirect: 'manual' });
  ok(r.status === 302 && /error=/.test(r.headers.get('location')), 'raw business id as state is rejected');
  ok(outbound.filter((o) => o.google).length === before, 'no token exchange for forged state');
  r = await call('POST', '/auth/google/connect-url', { token: 'tok_a' });
  ok(r.status === 200 && /state=/.test(r.data.url) && !/tok_a/.test(r.data.url), 'connect URL is signed and has no session token');

  // --- Login is case-insensitive ---
  const { hashPassword } = await import('./src/db.js');
  T.businesses.find((b) => b.id === 'b').password = hashPassword('correct horse');
  r = await call('POST', '/login', { body: { email: ' B@Example.com ', password: 'correct horse' } });
  ok(r.status === 200 && r.data.token, 'login ignores email case/whitespace');
} finally {
  server.close();
}

if (failed) { console.log(`\n${failed} test(s) failed`); process.exit(1); }
console.log('\nflow integration tests passed');
