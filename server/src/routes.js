import { Router } from 'express';
import crypto from 'crypto';
import { getDb, getBusiness, renderTemplate, hashPassword, verifyPassword, newToken, defaultTemplate, mapBusiness, mapCustomer, mapRequest, mapReview, mapReviewSummary, mapFeedback, mapPendingSend, mapActivity, seedDemoBusinessAnalytics } from './db.js';
import { auth, adminAuth, recordActivity, publicBusiness } from './auth.js';
import { enqueueSend, retrySend, getFailedSends, processDueSends } from './queue.js';
import { classifyOneReview, weeklyUpdateBusiness, getCurrentSummaryRow, issuesFromRow, runFirstClusteringForBusiness } from './ai.js';
import { listGoogleLocations, saveSelectedLocation, autoSelectLocationIfSingle, syncGoogleReviewsForBusiness, googleReviewReportUrl } from './google.js';
import { postReviewReplyIfGoogle } from './reviewReplies.js';
import { buildSupabaseGoogleAuthUrl, getPublicSupabaseConfig, signOAuthState, verifyOAuthState, verifySupabaseAccessToken } from './supabase-auth.js';
import { getCopy, defaultTemplateFor, defaultMessageTemplates, messagePresetsFor, normalizeCategory, renderBusinessTemplate, resolveMessageTemplates } from './categoryCopy.js';
import { resolveFrontendUrl, resolveGoogleRedirectUri, buildGoogleAuthUrl, googleClientId, googleClientSecret, GOOGLE_SIGNIN_SCOPES, GOOGLE_BUSINESS_SCOPES, googleAccessDeniedMessage } from './oauth-urls.js';
import { extractInboundMessages, extractDeliveryStatuses } from './sentimentFlow.js';
import { handleCustomerInbound, handleInboundText, applyDeliveryStatus } from './inbound.js';
import {
  assertCronAuthorized,
  extractPhoneNumberIds,
  inboundWebhookAuthorized,
  webhookAuthorized,
  inviteOnlySignup,
  isProduction,
  sanitizeShortText,
  validatePassword,
} from './security.js';
import { authRateLimiter, signupRateLimiter, webhookRateLimiter, publicFeedbackRateLimiter } from './securityMiddleware.js';
import { normalizePhone, phoneTail } from './phone.js';

/** Don't message the same phone again within this many days (protects the business from spamming). */
const RESEND_COOLDOWN_DAYS = Number(process.env.RESEND_COOLDOWN_DAYS || 30);
const MAX_IMPORT_ROWS = 1000;

const router = Router();

function positiveFollowUp(link) {
  return `That means a lot! Could you drop us a quick Google review? ${link}`;
}
function negativeFollowUp(_link) {
  return 'Sorry to hear that. Tell us what went wrong so we can fix it — this goes straight to the owner, not public.';
}

function effectiveDelay(business) {
  return business.demoMode ? 10 : (Number.isFinite(Number(business.delaySeconds)) ? Number(business.delaySeconds) : 1800);
}

function newId(prefix) {
  return `${prefix}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
}

/** After first Google review sync, cluster last-year complaints & suggestions for the owner. */
function triggerInitialInsights(businessId) {
  (async () => {
    try {
      const cur = await getCurrentSummaryRow(businessId);
      if (cur && issuesFromRow(cur).length > 0) return;
      await runFirstClusteringForBusiness(businessId);
    } catch (e) {
      console.error('initial AI insights failed (retry on cron):', e.message);
    }
  })();
}

export const MESSAGE_PRESETS = messagePresetsFor('restaurant');

export function render(business, customer) {
  const templates = resolveMessageTemplates(business);
  const flow = business.messageFlowMode || 'single';
  const template = (customer && customer.customMessage && customer.customMessage.trim())
    ? customer.customMessage
    : (flow === 'multi' ? templates.gate : templates.single);
  return renderBusinessTemplate(template, business, customer);
}

function renderConversation(business, customer, request, feedbackForCustomer) {
  const copy = getCopy(business.category);
  const history = Array.isArray(customer.waHistory) ? customer.waHistory : [];
  if (history.length) {
    const bubbles = [];
    if (request && request.status !== 'Scheduled') {
      bubbles.push({ from: 'business', type: 'text', text: request.message || render(business, customer) });
    }
    for (const h of history) {
      bubbles.push({
        from: h.from,
        type: h.type || (h.from === 'customer' ? 'text' : 'text'),
        text: h.text,
        private: !!h.private,
      });
    }
    if (customer.waStep === 'awaiting_sentiment') {
      bubbles.push({
        from: 'business',
        type: 'quickreply',
        text: 'How was your experience?',
        buttons: [{ label: '😊', value: 'positive' }, { label: '😞', value: 'negative' }],
      });
    }
    return bubbles;
  }

  const bubbles = [];
  const initialMsg = (request && request.message) ? request.message : render(business, customer);
  if (request && request.status !== 'Scheduled') {
    bubbles.push({ from: 'business', type: 'text', text: initialMsg });
  }
  if (customer.stage === 'opened' || customer.waStep === 'awaiting_sentiment') {
    bubbles.push({ from: 'business', type: 'quickreply', text: `How was your experience at ${copy.categoryLabel.toLowerCase() === 'gym' ? 'the gym' : 'our place'}?`, buttons: [{ label: '😊', value: 'positive' }, { label: '😞', value: 'negative' }] });
  }
  if (customer.sentiment === 'positive') {
    bubbles.push({ from: 'customer', type: 'reaction', text: '😊' });
  } else if (customer.sentiment === 'negative') {
    bubbles.push({ from: 'customer', type: 'reaction', text: '😞' });
    if (feedbackForCustomer && feedbackForCustomer.complaint) {
      bubbles.push({ from: 'customer', type: 'text', text: feedbackForCustomer.complaint, private: true });
    }
  }
  if (customer.stage === 'reviewed') {
    bubbles.push({ from: 'business', type: 'text', text: 'Thanks for the Google review! 🙌' });
  }
  return bubbles;
}

function enqueueCustomerSend(business, customer) {
  const message = render(business, customer);
  const delaySeconds = effectiveDelay(business);
  return enqueueSend({ businessId: business.id, customerId: customer.id, phone: customer.phone, message, delaySeconds });
}

async function performSendNow(business, customer, request) {
  const db = getDb();
  const message = render(business, customer);
  await db.from('requests').update({ message }).eq('id', request.id);
  await enqueueSend({ businessId: business.id, customerId: customer.id, phone: customer.phone, message, delaySeconds: 0 });
  if (global.__reviewbotPollNow) global.__reviewbotPollNow();
}

export function resumeScheduledSends() {}

function buildWeekly(reqs) {
  const weeks = [];
  const now = new Date();
  for (let i = 7; i >= 0; i--) {
    const end = new Date(now);
    end.setDate(end.getDate() - i * 7);
    if (i > 0) end.setHours(0, 0, 0, 0);
    const start = new Date(end);
    start.setDate(start.getDate() - 7);
    if (i === 0) start.setHours(0, 0, 0, 0);
    const count = reqs.filter((r) => {
      if (r.status === 'Scheduled') return false;
      const d = new Date(r.sentAt || r.createdAt);
      return d >= start && d < end;
    }).length;
    weeks.push({ label: `W${weeks.length + 1}`, count });
  }
  return weeks;
}

// Helper: fetch all requests for a business
async function getRequestsForBusiness(businessId) {
  const db = getDb();
  const { data } = await db.from('requests').select('*').eq('business_id', businessId);
  return (data || []).map(mapRequest);
}

// Helper: fetch all customers for a business
function deriveWaDeliveryStatus(c, failedSet) {
  if (c.waDeliveryStatus) return c.waDeliveryStatus;
  if (failedSet.has(c.id)) return 'failed';
  if (c.lastRequestStatus === 'Scheduled') return 'queued';
  if (c.lastRequestStatus === 'Sent' || c.lastRequestStatus === 'Opened' || c.lastRequestStatus === 'Reviewed') return 'sent';
  return null;
}

// Helper: fetch all customers for a business
async function getCustomersForBusiness(businessId) {
  const db = getDb();
  const { data } = await db.from('customers').select('*').eq('business_id', businessId);
  const { data: failed } = await db.from('pending_sends').select('customer_id').eq('business_id', businessId).eq('status', 'failed');
  const failedSet = new Set((failed || []).map((r) => r.customer_id));
  return (data || []).map((row) => {
    const c = mapCustomer(row);
    c.waDeliveryStatus = deriveWaDeliveryStatus(c, failedSet);
    return c;
  });
}

// Helper: fetch all reviews for a business
async function getReviewsForBusiness(businessId) {
  const db = getDb();
  const { data } = await db.from('reviews').select('*').eq('business_id', businessId);
  return (data || []).map(mapReview);
}

// Helper: fetch all feedback for a business
async function getFeedbackForBusiness(businessId) {
  const db = getDb();
  const { data } = await db.from('feedback').select('*').eq('business_id', businessId);
  return (data || []).map(mapFeedback);
}

// --- Auth ---
router.post('/login', authRateLimiter, async (req, res) => {
  const { email, password } = req.body || {};
  const db = getDb();
  const raw = String(email || '').trim();
  if (!raw) return res.status(401).json({ error: 'Invalid email or password' });
  let { data: bizData } = await db.from('businesses').select('*').eq('owner_email', raw.toLowerCase()).maybeSingle();
  if (!bizData && raw !== raw.toLowerCase()) {
    ({ data: bizData } = await db.from('businesses').select('*').eq('owner_email', raw).maybeSingle());
  }
  if (!bizData || !verifyPassword(password || '', bizData.password)) {
    return res.status(401).json({ error: 'Invalid email or password' });
  }
  const business = mapBusiness(bizData);
  const token = newToken();
  await db.from('sessions').insert({ token, business_id: business.id, created_at: new Date().toISOString() });
  res.json({ token, business: publicBusiness(business) });
});

router.post('/login/demo', authRateLimiter, async (req, res) => {
  const db = getDb();
  const { data: bizData } = await db.from('businesses').select('*').eq('is_demo', true).limit(1).maybeSingle();
  if (!bizData) return res.status(404).json({ error: 'Demo account not available' });
  const business = mapBusiness(bizData);
  await seedDemoBusinessAnalytics(business.id);
  const token = newToken();
  await db.from('sessions').insert({ token, business_id: business.id, created_at: new Date().toISOString() });
  res.json({ token, business: publicBusiness(business) });
});

router.post('/logout', auth, async (req, res) => {
  const db = getDb();
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  await db.from('sessions').delete().eq('token', token);
  res.json({ ok: true });
});

router.get('/config/public', (_req, res) => {
  res.json({
    ...getPublicSupabaseConfig(),
    signupMode: inviteOnlySignup() ? 'invite_only' : 'open',
  });
});

function verifyWhatsappWebhook(req, res) {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  const expected = process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN || '';
  if (mode === 'subscribe' && expected && token === expected) {
    return res.status(200).send(String(challenge || ''));
  }
  if (mode === 'subscribe' && !expected) {
    if (isProduction()) {
      return res.status(503).json({ error: 'WHATSAPP_WEBHOOK_VERIFY_TOKEN is not configured' });
    }
    return res.status(200).send(String(challenge || ''));
  }
  return res.status(403).json({ error: 'Forbidden' });
}

async function businessIdsForPayload(payload) {
  const numberIds = extractPhoneNumberIds(payload);
  if (!numberIds.length) return null;
  const { data } = await getDb().from('businesses').select('id').in('whatsapp_phone_number_id', numberIds);
  return data?.length ? data.map((b) => b.id) : null;
}

async function processWebhookPayload(payload, res) {
  const messages = extractInboundMessages(payload);
  const statuses = extractDeliveryStatuses(payload);
  const businessIds = await businessIdsForPayload(payload);
  const results = [];
  for (const msg of messages) {
    try {
      results.push(await handleInboundText(msg.phone, msg.text, { businessIds }));
    } catch (e) {
      results.push({ ok: false, phone: msg.phone, error: e.message });
    }
  }
  let deliveries = 0;
  for (const st of statuses) {
    try {
      const r = await applyDeliveryStatus(st.phone, st.status, { businessIds });
      if (r?.ok && !r.skipped) deliveries += 1;
    } catch (e) {
      results.push({ ok: false, phone: st.phone, error: e.message });
    }
  }
  // Don't echo per-customer details back to the caller.
  res.json({ ok: true, received: messages.length, deliveries, matched: results.filter((r) => r?.ok).length });
}

router.get('/webhooks/whatsapp', webhookRateLimiter, verifyWhatsappWebhook);
router.post('/webhooks/whatsapp', webhookRateLimiter, async (req, res) => {
  if (!webhookAuthorized(req)) return res.status(403).json({ error: 'Forbidden' });
  try {
    await processWebhookPayload(req.body || {}, res);
  } catch (e) {
    console.error('webhook failed:', e.message);
    res.status(500).json({ error: 'Webhook processing failed' });
  }
});
router.post('/webhooks/aisensy', webhookRateLimiter, async (req, res) => {
  if (!webhookAuthorized(req)) return res.status(403).json({ error: 'Forbidden' });
  try {
    await processWebhookPayload(req.body || {}, res);
  } catch (e) {
    console.error('webhook failed:', e.message);
    res.status(500).json({ error: 'Webhook processing failed' });
  }
});
router.post('/webhooks/inbound', webhookRateLimiter, async (req, res) => {
  if (!inboundWebhookAuthorized(req)) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  try {
    await processWebhookPayload(req.body || {}, res);
  } catch (e) {
    console.error('webhook failed:', e.message);
    res.status(500).json({ error: 'Webhook processing failed' });
  }
});

router.get('/auth/supabase/google', (req, res) => {
  try {
    const businessName = req.query.businessName ? String(req.query.businessName).trim() : '';
    const params = new URLSearchParams({ intent: 'signup' });
    if (businessName) params.set('businessName', businessName);
    res.redirect(307, `/api/auth/google/start?${params.toString()}`);
  } catch (e) {
    res.status(500).json({ error: e.message || 'Google login is not configured' });
  }
});

async function findOrCreateBusinessForGoogle({ email, businessName, mode }) {
  const db = getDb();
  const em = String(email || '').trim().toLowerCase();
  if (!em) return { error: 'Google account did not return an email address' };

  const { data: existingBiz } = await db.from('businesses').select('*').eq('owner_email', em).maybeSingle();
  if (existingBiz) {
    if (mode === 'login' || mode === 'signup') return { businessId: existingBiz.id, isNew: false };
  }
  if (mode === 'login') return { error: 'No Revsy account found for this Google email. Create an account first.' };

  const name = sanitizeShortText((businessName && String(businessName).trim()) || em.split('@')[0], 120);
  const { data: invite } = await db.from('invited_emails').select('*').eq('email', em).eq('used', false).maybeSingle();
  if (inviteOnlySignup() && !invite) {
    return { error: 'Revsy is invite-only. Use the email your Revsy contact invited, or ask them to send an invite.' };
  }
  const preApproved = !!invite;
  if (invite) await db.from('invited_emails').update({ used: true }).eq('id', invite.id);

  const businessId = newId('biz');
  const oauthTemplates = defaultMessageTemplates('restaurant');
  await db.from('businesses').insert({
    id: businessId,
    name,
    owner_email: em,
    password: hashPassword(crypto.randomBytes(32).toString('hex')),
    is_demo: false,
    google_review_link: '',
    feedback_link: '',
    address: '',
    phone: '',
    description: '',
    message_template: oauthTemplates.gate,
    message_templates: oauthTemplates,
    delay_seconds: 1800,
    demo_mode: false,
    subscription_status: 'trial',
    created_at: new Date().toISOString(),
    reviews_received: 0,
    place_id: '',
    whatsapp_bsp: '',
    whatsapp_api_key: '',
    whatsapp_phone_number_id: '',
    whatsapp_status: 'not_connected',
    google_access_token: null,
    google_refresh_token: null,
    google_token_expires_at: null,
    google_connected: false,
    google_account_email: null,
    onboarding_completed: false,
    approval_status: 'pending_approval',
    pre_approved: preApproved,
    approved_at: null,
    rejected_at: null,
    category: 'restaurant',
    category_set: false,
  });
  return { businessId, isNew: true };
}

async function exchangeGoogleAuthCode(req, code) {
  const clientId = googleClientId();
  const clientSecret = googleClientSecret();
  const redirectUri = resolveGoogleRedirectUri(req);
  if (!clientId || !clientSecret || !redirectUri) throw new Error('Google OAuth not configured');
  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code: String(code),
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    }),
  });
  const tokenData = await tokenRes.json();
  if (!tokenRes.ok) throw new Error('Token exchange failed: ' + JSON.stringify(tokenData));
  return tokenData;
}

async function applyGoogleBusinessTokens(businessId, tokenData) {
  const db = getDb();
  const accessToken = tokenData.access_token;
  const refreshToken = tokenData.refresh_token;
  const expiresAt = new Date(Date.now() + (tokenData.expires_in || 3600) * 1000).toISOString();

  let accountEmail = null;
  try {
    const infoRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const info = await infoRes.json();
    accountEmail = info.email || null;
  } catch {}

  const existingBiz = await getBusiness(businessId);
  const updates = {
    google_access_token: accessToken,
    google_refresh_token: refreshToken || existingBiz?.googleRefreshToken || null,
    google_token_expires_at: expiresAt,
    google_connected: true,
    google_account_email: accountEmail,
  };
  if (existingBiz?.preApproved) {
    updates.approval_status = 'approved';
    updates.approved_at = new Date().toISOString();
    updates.rejected_at = null;
  }
  await db.from('businesses').update(updates).eq('id', businessId);

  try {
    const fresh = await getBusiness(businessId);
    if (fresh) {
      await autoSelectLocationIfSingle(fresh);
      const bizForSync = await getBusiness(businessId);
      if (bizForSync?.googleLocationName) {
        await syncGoogleReviewsForBusiness(bizForSync, { classifyNegative: classifyOneReview });
        triggerInitialInsights(businessId);
      }
    }
  } catch (e) {
    console.error('post-oauth location/sync failed:', e.message);
  }

  return accountEmail;
}

async function createSessionForBusiness(businessId) {
  const db = getDb();
  const token = newToken();
  await db.from('sessions').insert({ token, business_id: businessId, created_at: new Date().toISOString() });
  return token;
}

router.get('/auth/google/start', (req, res) => {
  const intent = String(req.query.intent || 'signup').toLowerCase() === 'login' ? 'login' : 'signup';
  const businessName = req.query.businessName ? String(req.query.businessName).trim() : '';
  const clientId = googleClientId();
  const redirectUri = resolveGoogleRedirectUri(req);
  if (!clientId || !redirectUri) {
    return res.status(500).json({ error: 'Google OAuth not configured. Set GOOGLE_CLIENT_ID and GOOGLE_REDIRECT_URI env vars.' });
  }
  const oauthState = signOAuthState({ mode: intent, businessName, ts: Date.now() });
  const url = buildGoogleAuthUrl({
    clientId,
    redirectUri,
    state: oauthState,
    scopes: GOOGLE_SIGNIN_SCOPES,
    prompt: 'select_account',
    accessType: 'online',
  });
  res.redirect(url);
});

router.post('/auth/supabase', authRateLimiter, async (req, res) => {
  const { accessToken, businessName, oauthState } = req.body || {};
  if (!accessToken) return res.status(400).json({ error: 'accessToken is required' });
  const stateData = oauthState ? verifyOAuthState(oauthState) : null;
  const user = await verifySupabaseAccessToken(accessToken);
  if (!user?.email) return res.status(401).json({ error: 'Invalid Google session' });

  const email = String(user.email).trim().toLowerCase();
  const db = getDb();
  const { data: existingBiz } = await db.from('businesses').select('*').eq('owner_email', email).maybeSingle();

  let businessId;
  if (existingBiz) {
    businessId = existingBiz.id;
  } else {
    const { data: invite } = await db.from('invited_emails').select('*').eq('email', email).eq('used', false).maybeSingle();
    if (inviteOnlySignup() && !invite) {
      return res.status(403).json({ error: 'Revsy is invite-only. Sign in only works after your contact invites your email in Admin.' });
    }
    const nameFromState = stateData?.businessName || businessName;
    const name = sanitizeShortText(
      nameFromState?.trim()
      || user.user_metadata?.business_name
      || user.user_metadata?.full_name
      || email.split('@')[0],
      120,
    );
    const preApproved = !!invite;
    if (invite) await db.from('invited_emails').update({ used: true }).eq('id', invite.id);
    businessId = newId('biz');
    const oauthTemplates = defaultMessageTemplates('restaurant');
    await db.from('businesses').insert({
      id: businessId,
      name,
      owner_email: email,
      password: hashPassword(crypto.randomBytes(32).toString('hex')),
      is_demo: false,
      google_review_link: '',
      feedback_link: '',
      address: '',
      phone: '',
      description: '',
      message_template: oauthTemplates.gate,
      message_templates: oauthTemplates,
      delay_seconds: 1800,
      demo_mode: false,
      subscription_status: 'trial',
      created_at: new Date().toISOString(),
      reviews_received: 0,
      place_id: '',
      whatsapp_bsp: '',
      whatsapp_api_key: '',
      whatsapp_phone_number_id: '',
      whatsapp_status: 'not_connected',
      google_access_token: null,
      google_refresh_token: null,
      google_token_expires_at: null,
      google_connected: false,
      google_account_email: null,
      onboarding_completed: false,
      approval_status: 'pending_approval',
      pre_approved: preApproved,
      approved_at: null,
      rejected_at: null,
      category: 'restaurant',
      category_set: false,
    });
  }

  const business = await getBusiness(businessId);
  const token = newToken();
  await db.from('sessions').insert({ token, business_id: businessId, created_at: new Date().toISOString() });
  res.json({
    token,
    business: publicBusiness(business),
    startGbpOAuth: !business.googleConnected,
  });
});

router.post('/admin/login', authRateLimiter, async (req, res) => {
  const { email, password } = req.body || {};
  const db = getDb();
  const { data } = await db.from('admins').select('*').eq('email', String(email || '').trim().toLowerCase()).maybeSingle();
  if (!data || !verifyPassword(password || '', data.password_hash)) {
    return res.status(401).json({ error: 'Invalid email or password' });
  }
  const token = newToken();
  await db.from('admin_sessions').insert({ token, admin_id: data.id, created_at: new Date().toISOString() });
  res.json({ token, admin: { id: data.id, email: data.email } });
});

router.post('/admin/logout', adminAuth, async (req, res) => {
  const db = getDb();
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  await db.from('admin_sessions').delete().eq('token', token);
  res.json({ ok: true });
});

// --- Dashboard ---
router.get('/dashboard', auth, async (req, res) => {
  processDueSends().catch(() => {});
  const biz = req.business;
  const reqs = await getRequestsForBusiness(biz.id);
  const sent = reqs.filter((r) => r.status !== 'Scheduled').length;
  const received = biz.reviewsReceived || 0;
  const failedSendsRaw = await getFailedSends(biz.id);
  const customersList = await getCustomersForBusiness(biz.id);
  const customerMap = new Map(customersList.map(c => [c.id, c]));
  const failedSends = failedSendsRaw.map((s) => ({
    id: s.id, customerId: s.customerId, customerName: customerMap.get(s.customerId)?.name || s.phone,
    phone: s.phone, error: s.error, retryCount: s.retryCount,
  }));
  const recent = [...reqs]
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .slice(0, 10)
    .map((r) => {
      const cust = customerMap.get(r.customerId);
      return { id: r.id, customerName: r.customerName, phone: r.phone, status: r.status, reaction: r.reaction || null, hasCustomMessage: !!(cust && cust.customMessage && cust.customMessage.trim()), createdAt: r.createdAt };
    });
  res.json({
    stats: { totalSent: sent, totalReceived: received, conversionRate: sent ? Math.round((received / sent) * 1000) / 10 : 0 },
    weekly: buildWeekly(reqs),
    recent, failedSends,
  });
});

// --- Customers ---
router.get('/customers', auth, async (req, res) => {
  const list = await getCustomersForBusiness(req.business.id);
  list.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  res.json({ customers: list.map(c => ({ ...c, hasCustomMessage: !!(c.customMessage && c.customMessage.trim()) })) });
});

router.get('/customers/:id', auth, async (req, res) => {
  const db = getDb();
  const { data } = await db.from('customers').select('*').eq('id', req.params.id).eq('business_id', req.business.id).single();
  if (!data) return res.status(404).json({ error: 'Customer not found' });
  const customer = mapCustomer(data);
  const { data: failedRow } = await db.from('pending_sends').select('id').eq('customer_id', customer.id).eq('status', 'failed').limit(1);
  customer.waDeliveryStatus = deriveWaDeliveryStatus(customer, new Set(failedRow?.length ? [customer.id] : []));
  const { data: reqsData } = await db.from('requests').select('*').eq('customer_id', customer.id).order('created_at', { ascending: false });
  const requests = (reqsData || []).map(mapRequest);
  const { data: fbData } = await db.from('feedback').select('*').eq('customer_id', customer.id).single();
  const feedbackForCustomer = fbData ? mapFeedback(fbData) : null;
  const conversation = renderConversation(req.business, customer, requests[0], feedbackForCustomer);
  res.json({
    customer: { ...customer, hasCustomMessage: !!(customer.customMessage && customer.customMessage.trim()) },
    requests, conversation,
    config: { googleReviewLink: req.business.googleReviewLink, feedbackLink: req.business.feedbackLink, messageTemplate: req.business.messageTemplate },
  });
});

/** Unapproved businesses can explore the app but not message real customers yet. */
function sendingBlockedReason(business) {
  if (business.isDemo) return null;
  if (business.approvalStatus === 'rejected') return 'Your account was not approved. Contact Revsy support.';
  if (business.approvalStatus !== 'approved') return 'Your account is awaiting approval — you can send review requests once it is approved.';
  return null;
}

/**
 * Look for an existing customer of this business with the same number.
 * Returns { optedOut, recent } so callers can avoid spamming or messaging people who said STOP.
 */
async function checkExistingPhone(businessId, normalizedPhone) {
  const db = getDb();
  const tail = phoneTail(normalizedPhone);
  const { data } = await db.from('customers').select('id, name, phone, wa_step, last_request_at, created_at')
    .eq('business_id', businessId).like('phone', `%${tail.slice(-4)}`).limit(500);
  const same = (data || []).filter((c) => phoneTail(c.phone) === tail);
  const optedOut = same.find((c) => c.wa_step === 'opted_out') || null;
  const cutoff = Date.now() - RESEND_COOLDOWN_DAYS * 86400000;
  const recent = same.find((c) => new Date(c.last_request_at || c.created_at).getTime() > cutoff) || null;
  return { optedOut, recent };
}

/**
 * Validate + create a customer and schedule their WhatsApp. Returns { customer } or { error, code, status }.
 * `force` skips the cooldown check (never the opt-out check).
 */
async function createCustomerAndSchedule(business, rawName, rawPhone, { force = false } = {}) {
  const db = getDb();
  const name = sanitizeShortText(rawName, 120);
  if (!name) return { error: 'Name is required', code: 'invalid_name', status: 400 };
  const phone = normalizePhone(rawPhone);
  if (!phone) return { error: `"${sanitizeShortText(rawPhone, 30)}" is not a valid mobile number`, code: 'invalid_phone', status: 400 };

  const existing = await checkExistingPhone(business.id, phone);
  if (existing.optedOut) {
    return { error: `${phone} replied STOP earlier and can't be messaged again`, code: 'opted_out', status: 409 };
  }
  if (existing.recent && !force) {
    return {
      error: `${existing.recent.name} (${phone}) was already contacted in the last ${RESEND_COOLDOWN_DAYS} days`,
      code: 'duplicate_recent',
      status: 409,
      existingCustomerId: existing.recent.id,
    };
  }

  const customerId = newId('cust');
  const requestId = newId('req');
  const now = new Date().toISOString();
  const customerRow = { id: customerId, business_id: business.id, name, phone, custom_message: '', stage: 'to_send', sentiment: null, complaint: '', created_at: now, last_request_at: null, last_request_status: 'Scheduled', wa_step: 'awaiting_sentiment', wa_history: [] };
  const requestRow = { id: requestId, business_id: business.id, customer_id: customerId, customer_name: name, phone, message: '', status: 'Scheduled', created_at: now, sent_at: null, opened_at: null, reviewed_at: null };
  const { error: custErr } = await db.from('customers').insert(customerRow);
  if (custErr) return { error: 'Could not save customer', code: 'db_error', status: 500 };
  await db.from('requests').insert(requestRow);
  const customer = mapCustomer(customerRow);
  await enqueueCustomerSend(business, customer);
  return { customer, request: mapRequest(requestRow) };
}

router.post('/customers', auth, async (req, res) => {
  const { name, phone, force } = req.body || {};
  if (!name || !phone) return res.status(400).json({ error: 'Name and phone are required' });
  const blocked = sendingBlockedReason(req.business);
  if (blocked) return res.status(403).json({ error: blocked, code: 'not_approved' });
  const result = await createCustomerAndSchedule(req.business, name, phone, { force: force === true });
  if (result.error) {
    return res.status(result.status).json({ error: result.error, code: result.code, existingCustomerId: result.existingCustomerId });
  }
  processDueSends().catch(() => {});
  res.json({ customer: result.customer });
});

router.post('/customers/import', auth, async (req, res) => {
  const rows = Array.isArray(req.body?.customers) ? req.body.customers : [];
  const blocked = sendingBlockedReason(req.business);
  if (blocked) return res.status(403).json({ error: blocked, code: 'not_approved' });
  if (rows.length > MAX_IMPORT_ROWS) {
    return res.status(400).json({ error: `Import at most ${MAX_IMPORT_ROWS} rows at a time` });
  }
  const added = [];
  const skipped = [];
  const seen = new Set();
  for (const row of rows) {
    const name = String(row?.name || '').trim();
    const phone = String(row?.phone || '').trim();
    if (!name || !phone) { skipped.push({ name, phone, reason: 'Missing name or phone' }); continue; }
    const tail = phoneTail(normalizePhone(phone) || phone);
    if (seen.has(tail)) { skipped.push({ name, phone, reason: 'Duplicate in this file' }); continue; }
    seen.add(tail);
    const result = await createCustomerAndSchedule(req.business, name, phone);
    if (result.error) skipped.push({ name, phone, reason: result.error });
    else added.push(result.customer);
  }
  processDueSends().catch(() => {});
  res.json({ added: added.length, skipped: skipped.length, skippedRows: skipped.slice(0, 100), customers: added });
});

router.post('/customers/:id/send', auth, async (req, res) => {
  const db = getDb();
  const { data: custData } = await db.from('customers').select('*').eq('id', req.params.id).eq('business_id', req.business.id).single();
  if (!custData) return res.status(404).json({ error: 'Customer not found' });
  const customer = mapCustomer(custData);
  const blocked = sendingBlockedReason(req.business);
  if (blocked) return res.status(403).json({ error: blocked, code: 'not_approved' });
  if (customer.waStep === 'opted_out') return res.status(409).json({ error: `${customer.name} replied STOP and can't be messaged`, code: 'opted_out' });
  let { data: reqData } = await db.from('requests').select('*').eq('customer_id', customer.id).eq('status', 'Scheduled').single();
  if (!reqData) {
    const newRow = { id: newId('req'), business_id: req.business.id, customer_id: customer.id, customer_name: customer.name, phone: customer.phone, message: '', status: 'Scheduled', created_at: new Date().toISOString(), sent_at: null, opened_at: null, reviewed_at: null };
    await db.from('requests').insert(newRow);
    reqData = newRow;
  }
  const request = mapRequest(reqData);
  await performSendNow(req.business, customer, request);
  res.json({ request, customer: { id: customer.id, stage: customer.stage } });
});

router.post('/customers/:id/open', auth, async (req, res) => {
  const db = getDb();
  const { data: custData } = await db.from('customers').select('*').eq('id', req.params.id).eq('business_id', req.business.id).single();
  if (!custData) return res.status(404).json({ error: 'Customer not found' });
  const customer = mapCustomer(custData);
  if (customer.stage !== 'sent' && customer.stage !== 'to_send') {
    return res.status(400).json({ error: `Cannot open from stage "${customer.stage}"` });
  }
  const { data: reqData } = await db.from('requests').select('*').eq('customer_id', customer.id).order('created_at', { ascending: false }).limit(1).single();
  if (reqData) {
    const updates = {};
    if (!reqData.opened_at) updates.opened_at = new Date().toISOString();
    if (reqData.status === 'Sent') updates.status = 'Opened';
    await db.from('requests').update(updates).eq('id', reqData.id);
  }
  await db.from('customers').update({ stage: 'opened', last_request_status: 'Opened', wa_step: customer.waStep === 'idle' ? 'awaiting_sentiment' : customer.waStep }).eq('id', customer.id);
  res.json({ customer: { id: customer.id, stage: 'opened' } });
});

router.post('/customers/:id/reply', auth, async (req, res) => {
  const db = getDb();
  const { data: custData } = await db.from('customers').select('*').eq('id', req.params.id).eq('business_id', req.business.id).single();
  if (!custData) return res.status(404).json({ error: 'Customer not found' });
  const customer = mapCustomer(custData);
  const { reaction, text } = req.body || {};
  let inboundText = text;
  if (!inboundText) {
    if (reaction === 'positive') inboundText = '😊';
    else if (reaction === 'negative') inboundText = '😞';
  }
  if (!inboundText) return res.status(400).json({ error: 'reaction or text is required' });
  const result = await handleCustomerInbound(req.business, customer, String(inboundText));
  const { data: updated } = await db.from('customers').select('*').eq('id', customer.id).single();
  res.json({ customer: mapCustomer(updated), ...result });
});

router.post('/customers/:id/inbound', auth, async (req, res) => {
  const db = getDb();
  const { data: custData } = await db.from('customers').select('*').eq('id', req.params.id).eq('business_id', req.business.id).single();
  if (!custData) return res.status(404).json({ error: 'Customer not found' });
  const text = String(req.body?.text || '').trim();
  if (!text) return res.status(400).json({ error: 'text is required' });
  const result = await handleCustomerInbound(req.business, mapCustomer(custData), text);
  const { data: updated } = await db.from('customers').select('*').eq('id', req.params.id).single();
  res.json({ customer: mapCustomer(updated), ...result });
});

router.post('/customers/:id/review', auth, async (req, res) => {
  const db = getDb();
  const { data: custData } = await db.from('customers').select('*').eq('id', req.params.id).eq('business_id', req.business.id).single();
  if (!custData) return res.status(404).json({ error: 'Customer not found' });
  const customer = mapCustomer(custData);
  if (customer.stage !== 'positive') return res.status(400).json({ error: `Cannot review from stage "${customer.stage}"` });
  const { data: reqData } = await db.from('requests').select('*').eq('customer_id', customer.id).order('created_at', { ascending: false }).limit(1).single();
  const now = new Date().toISOString();
  if (reqData) await db.from('requests').update({ status: 'Reviewed', reviewed_at: reqData.reviewed_at || now }).eq('id', reqData.id);
  await db.from('customers').update({ stage: 'reviewed', last_request_status: 'Reviewed' }).eq('id', customer.id);
  const { data: already } = await db.from('reviews').select('*').eq('customer_id', customer.id).limit(1).single();
  if (!already) {
    await db.from('reviews').insert({ id: `rev_${customer.id}`, business_id: req.business.id, customer_id: customer.id, customer_name: customer.name, rating: 5, request_id: reqData ? reqData.id : null, sent_at: reqData ? reqData.sent_at : null, created_at: now });
    const { count } = await db.from('reviews').select('*', { count: 'exact', head: true }).eq('business_id', req.business.id);
    await db.from('businesses').update({ reviews_received: count || 0 }).eq('id', req.business.id);
  }
  const { count } = await db.from('reviews').select('*', { count: 'exact', head: true }).eq('business_id', req.business.id);
  res.json({ customer: { id: customer.id, stage: 'reviewed' }, reviewsReceived: count || 0 });
});

router.post('/customers/:id/feedback', auth, async (req, res) => {
  const db = getDb();
  const { data: custData } = await db.from('customers').select('*').eq('id', req.params.id).eq('business_id', req.business.id).single();
  if (!custData) return res.status(404).json({ error: 'Customer not found' });
  const customer = mapCustomer(custData);
  if (customer.stage !== 'negative') return res.status(400).json({ error: `Cannot submit feedback from stage "${customer.stage}"` });
  const { complaint, name, phone } = req.body || {};
  const text = (complaint && String(complaint).trim()) || customer.complaint || '';
  const now = new Date().toISOString();
  const { data: existing } = await db.from('feedback').select('*').eq('customer_id', customer.id).single();
  if (!existing) {
    await db.from('feedback').insert({ id: `fb_${customer.id}`, business_id: req.business.id, customer_id: customer.id, customer_name: customer.name, phone: customer.phone, complaint: text, type: 'complaint', created_at: now, submitted_at: now });
  } else {
    await db.from('feedback').update({ complaint: text, customer_name: name ? String(name).trim() : customer.name, phone: phone ? String(phone).trim() : customer.phone, submitted_at: now }).eq('id', existing.id);
  }
  await db.from('customers').update({ complaint: text }).eq('id', customer.id);
  res.json({ feedback: existing || { id: `fb_${customer.id}`, complaint: text }, customer: { id: customer.id, stage: 'negative' } });
});

router.post('/customers/:id/reset', auth, async (req, res) => {
  const db = getDb();
  const { data: custData } = await db.from('customers').select('*').eq('id', req.params.id).eq('business_id', req.business.id).single();
  if (!custData) return res.status(404).json({ error: 'Customer not found' });
  const customer = mapCustomer(custData);
  if (customer.waStep === 'opted_out') return res.status(409).json({ error: `${customer.name} opted out — their history is kept and they won't be messaged`, code: 'opted_out' });
  await db.from('customers').update({ stage: 'to_send', sentiment: null, complaint: '', wa_step: 'idle', wa_history: [], wa_delivery_status: null }).eq('id', customer.id);
  await db.from('feedback').delete().eq('customer_id', customer.id);
  await db.from('reviews').delete().eq('customer_id', customer.id);
  await db.from('requests').update({ status: 'Scheduled', reaction: null, opened_at: null, reviewed_at: null }).eq('customer_id', customer.id);
  const { count } = await db.from('reviews').select('*', { count: 'exact', head: true }).eq('business_id', req.business.id);
  await db.from('businesses').update({ reviews_received: count || 0 }).eq('id', req.business.id);
  res.json({ customer: { id: customer.id, stage: 'to_send' }, reviewsReceived: count || 0 });
});

router.put('/customers/:id', auth, async (req, res) => {
  const db = getDb();
  const { data: custData } = await db.from('customers').select('*').eq('id', req.params.id).eq('business_id', req.business.id).single();
  if (!custData) return res.status(404).json({ error: 'Customer not found' });
  const customer = mapCustomer(custData);
  const { name, phone, customMessage } = req.body || {};
  const updates = {};
  if (typeof name === 'string' && name.trim()) updates.name = name.trim();
  if (typeof phone === 'string' && phone.trim()) {
    const normalized = normalizePhone(phone);
    if (!normalized) return res.status(400).json({ error: 'Enter a valid mobile number' });
    updates.phone = normalized;
  }
  if (typeof customMessage === 'string') updates.custom_message = customMessage.slice(0, 1000);
  if (Object.keys(updates).length > 0) await db.from('customers').update(updates).eq('id', customer.id);
  const updated = { ...customer, ...updates };
  res.json({ customer: { id: updated.id, name: updated.name, phone: updated.phone, customMessage: updated.customMessage || updated.custom_message || '', hasCustomMessage: !!(updated.customMessage || updated.custom_message), stage: updated.stage, sentiment: updated.sentiment } });
});

router.post('/render', auth, async (req, res) => {
  const db = getDb();
  const { customerId, template, customerName } = req.body || {};
  let customer = null;
  if (customerId) {
    const { data } = await db.from('customers').select('*').eq('id', customerId).eq('business_id', req.business.id).single();
    if (data) customer = mapCustomer(data);
  }
  const effectiveTemplate = template && template.trim()
    ? template
    : (customer && customer.customMessage && customer.customMessage.trim()) ? customer.customMessage : req.business.messageTemplate;
    const message = renderTemplate(effectiveTemplate, {
      customerName: customerName || customer?.name || req.body?.fallbackName || 'Rahul Sharma',
      businessName: req.business.name,
      reviewLink: req.business.googleReviewLink,
      category: req.business.category,
    });
  res.json({ message, usingOverride: !!(customer && customer.customMessage && customer.customMessage.trim() && !template) });
});

router.get('/feedback', auth, async (req, res) => {
  const list = await getFeedbackForBusiness(req.business.id);
  list.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const suggestions = list.filter((f) => f.type === 'suggestion');
  const complaints = list.filter((f) => f.type !== 'suggestion');
  res.json({ feedback: list, suggestions, complaints, total: list.length });
});

router.get('/reviews', auth, async (req, res) => {
  const list = await getReviewsForBusiness(req.business.id);
  list.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  res.json({ reviews: list, total: list.length });
});

router.post('/reviews', auth, async (req, res) => {
  const db = getDb();
  const { customerId, customerName, rating } = req.body || {};
  const review = { id: newId('rev'), business_id: req.business.id, customer_id: customerId || null, customer_name: customerName || null, rating: Number.isFinite(Number(rating)) ? Number(rating) : 5, request_id: null, sent_at: null, created_at: new Date().toISOString() };
  await db.from('reviews').insert(review);
  const { count } = await db.from('reviews').select('*', { count: 'exact', head: true }).eq('business_id', req.business.id);
  await db.from('businesses').update({ reviews_received: count || 0 }).eq('id', req.business.id);
  res.json({ review: mapReview(review), total: count || 0 });
});

router.delete('/reviews/last', auth, async (req, res) => {
  const db = getDb();
  const { data: mine } = await db.from('reviews').select('*').eq('business_id', req.business.id).order('created_at', { ascending: false }).limit(1);
  if (!mine || mine.length === 0) return res.status(404).json({ error: 'No reviews to remove' });
  await db.from('reviews').delete().eq('id', mine[0].id);
  const { count } = await db.from('reviews').select('*', { count: 'exact', head: true }).eq('business_id', req.business.id);
  await db.from('businesses').update({ reviews_received: count || 0 }).eq('id', req.business.id);
  res.json({ ok: true });
});

router.get('/reviews/list', auth, async (req, res) => {
  const biz = req.business;
  const reviews = await getReviewsForBusiness(biz.id);
  const positive = reviews.filter((r) => (r.rating || 5) >= 4).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).map((r) => ({
    id: r.id, customerName: r.customerName || 'Anonymous', rating: r.rating, text: r.text || '', source: r.source || 'internal',
    createdAt: r.createdAt, isRead: !!r.isRead, suspectedFake: !!r.suspectedFake, googleReplyPostedAt: r.googleReplyPostedAt || null,
    positiveAiSummary: r.positiveAiSummary || null,
  }));
  const negativeFromReviews = reviews.filter((r) => (r.rating || 5) < 4).map((r) => ({
    id: r.id, customerName: r.customerName || 'Anonymous', rating: r.rating, text: r.text || '', source: r.source || 'google',
    createdAt: r.createdAt, isRead: !!r.isRead, aiFlag: r.aiFlag || null, aiIssueId: r.aiIssueId || null,
    suspectedFake: !!r.suspectedFake, googleReviewId: r.googleReviewId || null, googleReplyPostedAt: r.googleReplyPostedAt || null,
  }));
  const feedbackList = await getFeedbackForBusiness(biz.id);
  const suggestions = feedbackList.filter((f) => f.type === 'suggestion').sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const complaints = feedbackList.filter((f) => f.type !== 'suggestion').sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const negative = negativeFromReviews.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  res.json({ positive, negative, suggestions, complaints, googleReportUrl: googleReviewReportUrl(biz) });
});

router.get('/reviews/reply-audit', auth, async (req, res) => {
  const db = getDb();
  const { data } = await db.from('review_reply_audit')
    .select('*')
    .eq('business_id', req.business.id)
    .order('posted_at', { ascending: false })
    .limit(50);
  res.json({
    entries: (data || []).map((row) => ({
      id: row.id,
      reviewId: row.review_id,
      action: row.action,
      templateKey: row.template_key,
      replyText: row.reply_text,
      googleReviewId: row.google_review_id,
      success: !!row.success,
      errorMessage: row.error_message,
      postedAt: row.posted_at,
    })),
  });
});

router.post('/reviews/:id/read', auth, async (req, res) => {
  const db = getDb();
  const biz = req.business;
  const { data: row } = await db.from('reviews').select('*').eq('id', req.params.id).eq('business_id', biz.id).single();
  if (!row) return res.status(404).json({ error: 'Review not found' });

  const isPositive = (row.rating || 5) >= 4;
  if (!isPositive) {
    return res.status(400).json({ error: 'Use Acknowledge or Flag for negative reviews' });
  }

  await db.from('reviews').update({ is_read: true }).eq('id', row.id).eq('business_id', biz.id);
  res.json({
    ok: true,
    googleReplyPosted: !!row.google_reply_posted_at,
    autoThankYou: true,
  });
});

router.post('/reviews/:id/thank-you', auth, async (req, res) => {
  const db = getDb();
  const biz = req.business;
  const { data: row } = await db.from('reviews').select('*').eq('id', req.params.id).eq('business_id', biz.id).single();
  if (!row) return res.status(404).json({ error: 'Review not found' });
  if ((row.rating || 5) < 4) return res.status(400).json({ error: 'Thank-you replies are only for positive reviews' });

  const { processNewPositiveGoogleReview } = await import('./ai.js');
  const result = await processNewPositiveGoogleReview(biz, row);
  if (result.googleError && row.source === 'google' && !biz.isDemo) {
    return res.json({ ok: false, googleReplyPosted: false, warning: result.googleError });
  }
  res.json({ ok: true, googleReplyPosted: !!result.googlePosted });
});

router.post('/reviews/:id/acknowledge', auth, async (req, res) => {
  const db = getDb();
  const biz = req.business;
  const { data: row } = await db.from('reviews').select('*').eq('id', req.params.id).eq('business_id', biz.id).single();
  if (!row) return res.status(404).json({ error: 'Review not found' });
  if ((row.rating || 5) >= 4) return res.status(400).json({ error: 'Acknowledge is only for negative reviews' });

  const templates = resolveMessageTemplates(biz);
  const replyText = renderBusinessTemplate(templates.negativeAcknowledge, biz, { name: row.customer_name });
  const { googlePosted, googleError } = await postReviewReplyIfGoogle(biz, row, replyText, 'negativeAcknowledge', 'negative_acknowledge');

  if (googleError && row.source === 'google' && !biz.isDemo) {
    return res.json({ ok: true, googleReplyPosted: false, warning: `Marked read but Google reply failed: ${googleError}` });
  }
  res.json({ ok: true, googleReplyPosted: googlePosted });
});

router.post('/reviews/:id/flag-fake', auth, async (req, res) => {
  const db = getDb();
  const biz = req.business;
  const { data: row } = await db.from('reviews').select('*').eq('id', req.params.id).eq('business_id', biz.id).single();
  if (!row) return res.status(404).json({ error: 'Review not found' });

  await db.from('reviews').update({
    is_read: true,
    suspected_fake: true,
    ai_flag: 'excluded',
  }).eq('id', row.id).eq('business_id', biz.id);

  await logReplyAudit(db, {
    businessId: biz.id,
    reviewId: row.id,
    action: 'flag_suspected_fake',
    templateKey: null,
    replyText: '',
    googleReviewId: row.google_review_id,
    success: true,
    errorMessage: null,
  });

  res.json({ ok: true, reportUrl: googleReviewReportUrl(biz) });
});

router.get('/reviews/all', auth, async (req, res) => {
  const db = getDb();
  const page = Math.max(1, parseInt(req.query.page || '1', 10));
  const per = 20;
  const { data, count } = await db.from('reviews').select('*', { count: 'exact' }).eq('business_id', req.business.id).order('created_at', { ascending: false }).range((page - 1) * per, page * per - 1);
  res.json({ reviews: (data || []).map(mapReview), total: count || 0, page, perPage: per, pages: Math.ceil((count || 0) / per) });
});

router.get('/reviews/summaries', auth, async (req, res) => {
  const db = getDb();
  const { data } = await db.from('review_summaries').select('*').eq('business_id', req.business.id).order('created_at', { ascending: false }).limit(10);
  const list = (data || []).map(mapReviewSummary);
  res.json({ summaries: list, current: list[0] || null });
});

router.post('/reviews/summaries/:id/read', auth, async (req, res) => {
  const db = getDb();
  await db.from('review_summaries').update({ is_read: true }).eq('id', req.params.id).eq('business_id', req.business.id);
  res.json({ ok: true });
});

router.post('/reviews/summaries/issues/:issueId/read', auth, async (req, res) => {
  const db = getDb();
  const current = await getCurrentSummaryRow(req.business.id);
  if (!current) return res.status(404).json({ error: 'No insights yet' });
  const issues = issuesFromRow(current).map((i) => (i.id === req.params.issueId ? { ...i, is_read: true } : i));
  await db.from('review_summaries').update({ issues }).eq('id', current.id);
  res.json({ ok: true });
});

// Weekly cron: Vercel Cron calls GET /api/cron/weekly with Authorization: Bearer $CRON_SECRET
router.get('/cron/jobs', async (req, res) => {
  if (!assertCronAuthorized(req, res)) return;
  const sends = await processDueSends().catch((e) => ({ error: e.message }));
  const db = getDb();
  const { data: businesses } = await db.from('businesses').select('id').eq('approval_status', 'approved');
  const weekly = [];
  for (const row of (businesses || [])) {
    try {
      const biz = await getBusiness(row.id);
      if (biz?.googleConnected) {
        await syncGoogleReviewsForBusiness(biz, { classifyNegative: classifyOneReview });
      }
      weekly.push({ businessId: row.id, ...(await weeklyUpdateBusiness(row.id)) });
    } catch (e) { weekly.push({ businessId: row.id, error: e.message }); }
  }
  res.json({ ok: true, sends, weekly });
});

router.get('/cron/sends', async (req, res) => {
  if (!assertCronAuthorized(req, res)) return;
  try {
    const result = await processDueSends();
    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/cron/weekly', async (req, res) => {
  if (!assertCronAuthorized(req, res)) return;
  const db = getDb();
  const { data: businesses } = await db.from('businesses').select('*').eq('approval_status', 'approved');
  const results = [];
  for (const row of (businesses || [])) {
    try {
      const biz = await getBusiness(row.id);
      if (biz?.googleConnected) {
        await syncGoogleReviewsForBusiness(biz, { classifyNegative: classifyOneReview });
      }
      const r = await weeklyUpdateBusiness(row.id);
      results.push({ businessId: row.id, ...r });
    } catch (e) { results.push({ businessId: row.id, error: e.message }); }
  }
  res.json({ ok: true, results });
});


router.post('/reviews/google/sync', auth, async (req, res) => {
  const result = await syncGoogleReviewsForBusiness(req.business, { classifyNegative: classifyOneReview });
  triggerInitialInsights(req.business.id);
  res.json(result);
});

router.get('/onboarding/google/locations', auth, async (req, res) => {
  try {
    const locations = await listGoogleLocations(req.business);
    res.json({ locations, selected: req.business.googleLocationName || null });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

router.post('/onboarding/google/location', auth, async (req, res) => {
  const { locationName, accountName, title, placeId, reviewLink } = req.body || {};
  if (!locationName) return res.status(400).json({ error: 'locationName is required' });
  await saveSelectedLocation(req.business.id, {
    locationName,
    accountName,
    title,
    placeId,
    reviewLink: reviewLink || (placeId ? `https://search.google.com/local/writereview?placeid=${placeId}` : ''),
  });
  const biz = await getBusiness(req.business.id);
  syncGoogleReviewsForBusiness(biz, { classifyNegative: classifyOneReview })
    .then(() => triggerInitialInsights(req.business.id))
    .catch((e) => console.error(e));
  res.json({ ok: true, googleReviewLink: reviewLink || biz.googleReviewLink, placeId: placeId || biz.placeId });
});

router.get('/pending-sends/failed', auth, async (req, res) => {
  const db = getDb();
  const list = await getFailedSends(req.business.id);
  const customersList = await getCustomersForBusiness(req.business.id);
  const customerMap = new Map(customersList.map(c => [c.id, c]));
  res.json({ failed: list.map((s) => ({ id: s.id, customerId: s.customerId, phone: s.phone, error: s.error, retryCount: s.retryCount, customerName: customerMap.get(s.customerId)?.name || s.phone })) });
});

router.post('/pending-sends/:id/retry', auth, async (req, res) => {
  const blocked = sendingBlockedReason(req.business);
  if (blocked) return res.status(403).json({ error: blocked, code: 'not_approved' });
  const row = await retrySend(req.params.id, req.business.id);
  if (!row) return res.status(404).json({ error: 'Pending send not found' });
  res.json({ ok: true, status: row.status });
});

router.get('/analytics', auth, async (req, res) => {
  const biz = req.business;
  const reqs = await getRequestsForBusiness(biz.id);
  const reviews = await getReviewsForBusiness(biz.id);
  const customers = await getCustomersForBusiness(biz.id);
  const feedback = await getFeedbackForBusiness(biz.id);

  const now = new Date();
  const thisMonth = now.getMonth();
  const thisYear = now.getFullYear();
  const lastMonth = thisMonth === 0 ? 11 : thisMonth - 1;
  const lastYear = thisMonth === 0 ? thisYear - 1 : thisYear;

  const reviewsThisMonth = reviews.filter((r) => { const d = new Date(r.createdAt); return d.getFullYear() === thisYear && d.getMonth() === thisMonth; }).length;
  const reviewsLastMonth = reviews.filter((r) => { const d = new Date(r.createdAt); return d.getFullYear() === lastYear && d.getMonth() === lastMonth; }).length;
  const momPct = reviewsLastMonth ? Math.round(((reviewsThisMonth - reviewsLastMonth) / reviewsLastMonth) * 1000) / 10 : (reviewsThisMonth ? 100 : 0);

  const today = new Date(now); today.setHours(0, 0, 0, 0);
  const weeks = [];
  for (let i = 11; i >= 0; i--) {
    const weekEnd = new Date(today); weekEnd.setDate(weekEnd.getDate() - i * 7);
    const weekStart = new Date(weekEnd); weekStart.setDate(weekStart.getDate() - 7);
    const upper = i === 0 ? now : weekEnd;
    const inWeek = reviews.filter((r) => { const d = new Date(r.createdAt); return d >= weekStart && d < upper; });
    const positive = inWeek.filter((r) => (r.rating || 5) >= 4).length;
    const negative = inWeek.filter((r) => (r.rating || 5) < 4).length;
    weeks.push({ label: `W${12 - i}`, count: inWeek.length, positive, negative });
  }

  const dow = [0, 0, 0, 0, 0, 0, 0];
  for (const r of reviews) dow[new Date(r.createdAt).getDay()]++;

  const linked = reviews.filter((r) => r.sentAt && r.createdAt);
  let avgTimeToReview = null;
  if (linked.length) {
    const totalMs = linked.reduce((sum, r) => sum + (new Date(r.createdAt) - new Date(r.sentAt)), 0);
    avgTimeToReview = Math.round(totalMs / linked.length / 3600000);
  }

  const sent = reqs.filter((r) => r.status !== 'Scheduled').length;
  const opened = reqs.filter((r) => r.status === 'Opened' || r.status === 'Reviewed').length;
  const reviewed = reviews.length;
  const funnel = { sent, opened, reviewed, sentToOpenedPct: sent ? Math.round((opened / sent) * 1000) / 10 : 0, openedToReviewedPct: opened ? Math.round((reviewed / opened) * 1000) / 10 : 0, sentToReviewedPct: sent ? Math.round((reviewed / sent) * 1000) / 10 : 0 };

  const positives = customers.filter((c) => c.sentiment === 'positive').length;
  const negatives = customers.filter((c) => c.sentiment === 'negative').length;
  const totalReacted = positives + negatives;
  const positiveRate = totalReacted ? Math.round((positives / totalReacted) * 1000) / 10 : 0;

  const sentimentWeeks = [];
  for (let i = 11; i >= 0; i--) {
    const weekEnd = new Date(today); weekEnd.setDate(weekEnd.getDate() - i * 7);
    const weekStart = new Date(weekEnd); weekStart.setDate(weekStart.getDate() - 7);
    const upper = i === 0 ? now : weekEnd;
    const pos = customers.filter((c) => { if (c.sentiment !== 'positive') return false; const d = new Date(c.reactedAt || c.createdAt); return d >= weekStart && d < upper; }).length;
    const neg = customers.filter((c) => { if (c.sentiment !== 'negative') return false; const d = new Date(c.reactedAt || c.createdAt); return d >= weekStart && d < upper; }).length;
    const tot = pos + neg;
    sentimentWeeks.push({ label: `W${12 - i}`, positive: pos, negative: neg, rate: tot ? Math.round((pos / tot) * 1000) / 10 : null });
  }

  const keptOffGoogleThisMonth = feedback.filter((f) => f.type !== 'suggestion' && (() => { const d = new Date(f.createdAt); return d.getFullYear() === thisYear && d.getMonth() === thisMonth; })()).length;
  const recentFeedback = feedback.filter((f) => f.type !== 'suggestion').slice(0, 8).map((f) => ({ id: f.id, customerName: f.customerName, phone: f.phone, complaint: f.complaint, date: f.createdAt, type: f.type }));
  const recentSuggestions = feedback.filter((f) => f.type === 'suggestion').slice(0, 8).map((f) => ({ id: f.id, customerName: f.customerName, phone: f.phone, complaint: f.complaint, date: f.createdAt, type: f.type }));

  res.json({ total: reviews.length, reviewsThisMonth, reviewsLastMonth, momPct, weeks, dow, dowLabels: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], avgTimeToReview, funnel, sentiment: { positives, negatives, totalReacted, positiveRate, weeks: sentimentWeeks, keptOffGoogleThisMonth, recentFeedback, recentSuggestions } });
});

router.get('/activity', auth, async (req, res) => {
  const db = getDb();
  const { data } = await db.from('activities').select('*').eq('business_id', req.business.id).order('created_at', { ascending: false }).limit(30);
  res.json({ activities: (data || []).map(mapActivity) });
});

router.get('/settings', auth, (req, res) => {
  const b = req.business;
  const templates = resolveMessageTemplates(b);
  res.json({
    businessId: b.id,
    businessName: b.name,
    googleReviewLink: b.googleReviewLink,
    feedbackLink: b.feedbackLink,
    messageTemplate: templates.gate,
    messageTemplates: templates,
    delaySeconds: b.delaySeconds,
    demoMode: b.demoMode,
    reviewsReceived: b.reviewsReceived || 0,
    placeId: b.placeId || '',
    whatsappStatus: b.whatsapp?.status || 'not_connected',
    whatsappBsp: b.whatsapp?.bsp || '',
    whatsappCampaignName: b.whatsapp?.campaignName || '',
    onboardingCompleted: !!b.onboardingCompleted,
    isDemo: !!b.isDemo,
    googleConnected: !!b.googleConnected,
    approvalStatus: b.approvalStatus || 'pending_approval',
    category: b.category || 'restaurant',
    categorySet: !!b.categorySet,
    address: b.address || '',
    phone: b.phone || '',
    messageFlowMode: b.messageFlowMode || 'single',
    whatsappTemplateId: b.whatsapp?.templateId || '',
  });
});

router.put('/settings', auth, async (req, res) => {
  const db = getDb();
  const b = req.business;
  const {
    businessName, googleReviewLink, feedbackLink, messageTemplate, messageTemplates, delaySeconds, demoMode, placeId,
    whatsappCampaignName, whatsappBsp, whatsappTemplateId, messageFlowMode, category,
  } = req.body || {};
  const updates = {};
  if (typeof businessName === 'string' && businessName.trim()) updates.name = businessName.trim();
  if (typeof googleReviewLink === 'string') updates.google_review_link = googleReviewLink.trim();
  if (typeof feedbackLink === 'string') updates.feedback_link = feedbackLink.trim();
  const templatesPatch = { ...(b.messageTemplates || {}) };
  if (messageTemplates && typeof messageTemplates === 'object') {
    for (const key of ['single', 'gate', 'happyFollowup', 'googleAsk', 'sadFollowup', 'positiveReply', 'negativeAcknowledge']) {
      if (typeof messageTemplates[key] === 'string' && messageTemplates[key].trim()) {
        templatesPatch[key] = messageTemplates[key].trim();
      }
    }
  }
  if (typeof messageTemplate === 'string' && messageTemplate.trim()) {
    templatesPatch.gate = messageTemplate.trim();
    updates.message_template = messageTemplate.trim();
  } else if (templatesPatch.gate) {
    updates.message_template = templatesPatch.gate;
  }
  if (Object.keys(templatesPatch).length) updates.message_templates = templatesPatch;
  if (Number.isFinite(Number(delaySeconds))) updates.delay_seconds = Number(delaySeconds);
  if (typeof demoMode === 'boolean') updates.demo_mode = demoMode;
  if (typeof placeId === 'string') updates.place_id = placeId.trim();
  if (typeof category === 'string' && ['gym', 'restaurant'].includes(category)) {
    updates.category = category;
    updates.category_set = true;
  }
  if (messageFlowMode === 'single' || messageFlowMode === 'multi') {
    updates.message_flow_mode = messageFlowMode;
  }
  if (typeof whatsappTemplateId === 'string') {
    updates.whatsapp_template_id = whatsappTemplateId.trim();
  }
  if (typeof whatsappCampaignName === 'string' || typeof whatsappBsp === 'string') {
    const bsp = (typeof whatsappBsp === 'string' && whatsappBsp.trim()) ? whatsappBsp.trim() : (b.whatsapp?.bsp || 'SMSwala');
    const campaign = typeof whatsappCampaignName === 'string' ? whatsappCampaignName.trim() : (b.whatsapp?.campaignName || '');
    updates.whatsapp_bsp = campaign ? `${bsp}::${campaign}` : bsp;
  }
  if (Object.keys(updates).length > 0) await db.from('businesses').update(updates).eq('id', b.id);
  const updated = await getBusiness(b.id);
  const templates = resolveMessageTemplates(updated);
  res.json({
    businessName: updated.name,
    googleReviewLink: updated.googleReviewLink,
    feedbackLink: updated.feedbackLink,
    messageTemplate: templates.gate,
    messageTemplates: templates,
    delaySeconds: updated.delaySeconds,
    demoMode: updated.demoMode,
    reviewsReceived: updated.reviewsReceived || 0,
    placeId: updated.placeId || '',
    whatsappStatus: updated.whatsapp?.status || 'not_connected',
    whatsappBsp: updated.whatsapp?.bsp || '',
    messageFlowMode: updated.messageFlowMode || 'single',
    whatsappTemplateId: updated.whatsapp?.templateId || '',
  });
});

router.get('/message-preview', auth, (req, res) => {
  const b = req.business;
  const templates = resolveMessageTemplates(b);
  const sampleCustomer = { name: 'Rahul Sharma' };
  const primary = (b.messageFlowMode || 'single') === 'multi' ? templates.gate : templates.single;
  res.json({
    message: renderBusinessTemplate(primary, b, sampleCustomer),
    previews: {
      single: renderBusinessTemplate(templates.single, b, sampleCustomer),
      gate: renderBusinessTemplate(templates.gate, b, sampleCustomer),
      happyFollowup: renderBusinessTemplate(templates.happyFollowup, b, sampleCustomer),
      googleAsk: renderBusinessTemplate(templates.googleAsk, b, sampleCustomer),
      sadFollowup: renderBusinessTemplate(templates.sadFollowup, b, sampleCustomer),
    },
    effectiveDelay: effectiveDelay(b),
  });
});

// --- Onboarding gate ---
router.get('/onboarding/status', auth, async (req, res) => {
  const b = req.business;
  res.json({
    onboardingCompleted: !!b.onboardingCompleted,
    googleConnected: !!b.googleConnected,
    googleAccountEmail: b.googleAccountEmail || null,
    whatsappConnected: b.whatsapp?.status === 'connected',
    whatsappBsp: b.whatsapp?.bsp || null,
    approvalStatus: b.approvalStatus || 'pending_approval',
    preApproved: !!b.preApproved,
    isRejected: b.approvalStatus === 'rejected',
    googleLocationName: b.googleLocationName || null,
    needsLocation: !!b.googleConnected && !b.googleLocationName,
    category: b.category || 'restaurant',
    categorySet: !!b.categorySet,
    name: b.name || '',
    address: b.address || '',
    phone: b.phone || '',
  });
});

router.post('/onboarding/profile', auth, async (req, res) => {
  const db = getDb();
  const { name, address, phone } = req.body || {};
  const cat = 'restaurant';
  const templates = defaultMessageTemplates(cat);
  const updates = {
    category: cat,
    category_set: true,
    message_template: templates.single,
    message_templates: templates,
    message_flow_mode: 'single',
  };
  if (typeof name === 'string' && name.trim()) updates.name = name.trim();
  if (typeof address === 'string') updates.address = address.trim();
  if (typeof phone === 'string') updates.phone = phone.trim();
  await db.from('businesses').update(updates).eq('id', req.business.id);
  const updated = await getBusiness(req.business.id);
  res.json({ ok: true, category: updated.category, categorySet: true, name: updated.name, address: updated.address, phone: updated.phone });
});

router.post('/onboarding/whatsapp', auth, async (req, res) => {
  const db = getDb();
  const { apiKey, phoneNumberId, provider, campaignName, templateId } = req.body || {};
  if (!apiKey || !String(apiKey).trim()) return res.status(400).json({ error: 'WhatsApp API key is required' });
  const bsp = provider ? String(provider).trim() : 'SMSwala';
  const patch = {
    whatsapp_api_key: String(apiKey).trim(),
    whatsapp_bsp: campaignName ? `${bsp}::${campaignName}` : bsp,
    whatsapp_phone_number_id: phoneNumberId ? String(phoneNumberId).trim() : '',
    whatsapp_status: 'connected',
  };
  if (typeof templateId === 'string') patch.whatsapp_template_id = templateId.trim();
  await db.from('businesses').update(patch).eq('id', req.business.id);
  const updated = await getBusiness(req.business.id);
  const isApproved = updated.approvalStatus === 'approved';
  if (updated.googleConnected && updated.whatsapp.status === 'connected' && isApproved) {
    await db.from('businesses').update({ onboarding_completed: true }).eq('id', req.business.id);
  }
  res.json({ ok: true, whatsappConnected: true, approvalStatus: updated.approvalStatus });
});

function googleConnectUrl(req, businessId) {
  const clientId = googleClientId();
  const redirectUri = resolveGoogleRedirectUri(req);
  if (!clientId || !redirectUri) return null;
  return buildGoogleAuthUrl({
    clientId,
    redirectUri,
    // Signed + time-limited, so the callback can trust which business to attach Google to.
    state: signOAuthState({ mode: 'connect', businessId: String(businessId), ts: Date.now() }),
    scopes: GOOGLE_BUSINESS_SCOPES,
    prompt: 'consent',
    accessType: 'offline',
  });
}

// Preferred: the SPA asks for the URL with its Bearer token, then redirects (no token in URLs/logs).
router.post('/auth/google/connect-url', auth, (req, res) => {
  const url = googleConnectUrl(req, req.business.id);
  if (!url) return res.status(500).json({ error: 'Google OAuth not configured. Set GOOGLE_CLIENT_ID and GOOGLE_REDIRECT_URI env vars.' });
  res.json({ url });
});

// Legacy redirect form (?token=) kept for older clients.
router.get('/auth/google', async (req, res) => {
  const header = req.headers.authorization || '';
  const token = String(req.query.token || '') || (header.startsWith('Bearer ') ? header.slice(7) : '');
  let businessId = null;
  if (token) {
    const { data: sess } = await getDb().from('sessions').select('*').eq('token', token).maybeSingle();
    if (sess) businessId = sess.business_id;
  }
  if (!businessId) return res.status(401).json({ error: 'Unauthorized — login first' });
  const url = googleConnectUrl(req, businessId);
  if (!url) return res.status(500).json({ error: 'Google OAuth not configured. Set GOOGLE_CLIENT_ID and GOOGLE_REDIRECT_URI env vars.' });
  res.redirect(url);
});

router.get('/auth/google/callback', async (req, res) => {
  const frontendBase = resolveFrontendUrl(req);
  const oauthError = req.query.error ? String(req.query.error) : '';
  if (oauthError) {
    const msg = oauthError === 'access_denied'
      ? googleAccessDeniedMessage()
      : String(req.query.error_description || oauthError);
    return res.redirect(`${frontendBase}/auth/callback?error=${encodeURIComponent(msg)}&code=${encodeURIComponent(oauthError)}`);
  }

  const { code, state } = req.query;
  if (!code || !state) return res.status(400).send('Missing code or state');
  try {
    const stateData = verifyOAuthState(state);
    if (!stateData) {
      return res.redirect(`${frontendBase}/auth/callback?error=${encodeURIComponent('Google sign-in link expired. Please try again.')}`);
    }
    const tokenData = await exchangeGoogleAuthCode(req, code);

    if (stateData?.mode === 'signup' || stateData?.mode === 'login') {
      let accountEmail = null;
      try {
        const infoRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
          headers: { Authorization: `Bearer ${tokenData.access_token}` },
        });
        const info = await infoRes.json();
        accountEmail = info.email || null;
      } catch {}

      const result = await findOrCreateBusinessForGoogle({
        email: accountEmail,
        businessName: stateData.businessName,
        mode: stateData.mode,
      });
      if (result.error) {
        return res.redirect(`${frontendBase}/auth/callback?error=${encodeURIComponent(result.error)}`);
      }

      if (accountEmail) {
        const db = getDb();
        await db.from('businesses').update({ google_account_email: accountEmail }).eq('id', result.businessId);
      }

      const sessionToken = await createSessionForBusiness(result.businessId);
      const biz = await getBusiness(result.businessId);
      const dest = biz?.onboardingCompleted ? '/dashboard' : '/onboarding';
      return res.redirect(`${frontendBase}/auth/callback?token=${encodeURIComponent(sessionToken)}&google=signin&next=${encodeURIComponent(dest)}`);
    }

    if (stateData?.mode !== 'connect' || !stateData.businessId) {
      return res.redirect(`${frontendBase}/auth/callback?error=${encodeURIComponent('Google connection link expired. Please try again.')}`);
    }
    const businessId = String(stateData.businessId);
    await applyGoogleBusinessTokens(businessId, tokenData);

    const biz = await getBusiness(businessId);
    const isApproved = biz && biz.approvalStatus === 'approved';
    if (biz && biz.whatsapp.status === 'connected' && isApproved) {
      const db = getDb();
      await db.from('businesses').update({ onboarding_completed: true }).eq('id', businessId);
    }

    const redirectTo = `${String(frontendBase).replace(/\/$/, '')}/onboarding?google=success`;
    res.redirect(redirectTo || '/onboarding?google=success');
  } catch (e) {
    const msg = String(e.message || 'OAuth callback failed');
    res.redirect(`${frontendBase}/auth/callback?error=${encodeURIComponent(msg)}`);
  }
});

router.post('/onboarding/complete', auth, async (req, res) => {
  const b = req.business;
  if (!b.categorySet) return res.status(400).json({ error: 'Complete your business profile first' });
  if (!b.googleConnected) return res.status(400).json({ error: 'Google not connected yet' });
  if (b.whatsapp?.status !== 'connected') return res.status(400).json({ error: 'WhatsApp not connected yet' });
  if (b.approvalStatus !== 'approved') return res.status(400).json({ error: 'Waiting for admin approval' });
  const db = getDb();
  await db.from('businesses').update({ onboarding_completed: true }).eq('id', b.id);
  res.json({ ok: true, onboardingCompleted: true });
});

router.post('/reviews/increment', auth, async (req, res) => {
  const db = getDb();
  await db.from('reviews').insert({ id: newId('rev'), business_id: req.business.id, customer_id: null, customer_name: null, rating: 5, request_id: null, sent_at: null, created_at: new Date().toISOString() });
  const { count } = await db.from('reviews').select('*', { count: 'exact', head: true }).eq('business_id', req.business.id);
  await db.from('businesses').update({ reviews_received: count || 0 }).eq('id', req.business.id);
  res.json({ reviewsReceived: count || 0 });
});

router.post('/reviews/decrement', auth, async (req, res) => {
  const db = getDb();
  const { data: mine } = await db.from('reviews').select('*').eq('business_id', req.business.id).order('created_at', { ascending: false }).limit(1);
  if (mine && mine.length > 0) await db.from('reviews').delete().eq('id', mine[0].id);
  const { count } = await db.from('reviews').select('*', { count: 'exact', head: true }).eq('business_id', req.business.id);
  await db.from('businesses').update({ reviews_received: count || 0 }).eq('id', req.business.id);
  res.json({ reviewsReceived: count || 0 });
});

router.get('/admin/businesses', adminAuth, async (req, res) => {
  const db = getDb();
  const { data: businesses } = await db.from('businesses').select('*');
  const list = [];
  for (const b of (businesses || [])) {
    const { count: reqCount } = await db.from('requests').select('*', { count: 'exact', head: true }).eq('business_id', b.id).neq('status', 'Scheduled');
    const { count: custCount } = await db.from('customers').select('*', { count: 'exact', head: true }).eq('business_id', b.id);
    const { count: reviewCount } = await db.from('reviews').select('*', { count: 'exact', head: true }).eq('business_id', b.id);
    list.push({
      id: b.id, name: b.name, ownerEmail: b.owner_email, category: b.category || 'restaurant', subscriptionStatus: b.subscription_status, isDemo: !!b.is_demo,
      approvalStatus: b.approval_status || 'pending_approval', googleConnected: !!b.google_connected,
      requestsSent: reqCount || 0, customersCount: custCount || 0, reviewsCount: reviewCount || 0, createdAt: b.created_at,
      whatsapp: { bsp: b.whatsapp_bsp || '', status: b.whatsapp_status || 'not_connected', phoneNumberId: b.whatsapp_phone_number_id || '', campaignName: b.whatsapp_campaign_name || '' },
      placeId: b.place_id || '', googleReviewLink: b.google_review_link || '',
    });
  }
  res.json({ businesses: list });
});

router.post('/admin/businesses', adminAuth, async (req, res) => {
  const db = getDb();
  const { name, ownerEmail, password, googleReviewLink, category } = req.body || {};
  if (!name || !ownerEmail || !password) return res.status(400).json({ error: 'name, ownerEmail and password are required' });
  const em = String(ownerEmail).trim().toLowerCase();
  const pwErr = validatePassword(password);
  if (pwErr) return res.status(400).json({ error: pwErr });
  const { data: existing } = await db.from('businesses').select('id').eq('owner_email', em).maybeSingle();
  if (existing) return res.status(409).json({ error: 'A business with that owner email already exists' });
  const adminTemplates = defaultMessageTemplates(normalizeCategory(category));
  const business = {
    id: newId('biz'), name: sanitizeShortText(name, 120), owner_email: em, password: hashPassword(password), is_demo: false,
    google_review_link: googleReviewLink ? String(googleReviewLink).trim() : '', feedback_link: '', address: '', phone: '', description: '',
    message_template: adminTemplates.single, message_templates: adminTemplates, delay_seconds: 7200, demo_mode: false, subscription_status: 'trial', created_at: new Date().toISOString(),
    reviews_received: 0, place_id: '', whatsapp_bsp: '', whatsapp_api_key: '', whatsapp_phone_number_id: '', whatsapp_status: 'not_connected',
    google_access_token: null, google_refresh_token: null, google_token_expires_at: null, google_connected: false, google_account_email: null, onboarding_completed: false,
    category: normalizeCategory(category), category_set: ['gym', 'restaurant'].includes(String(category || '').toLowerCase()),
  };
  await db.from('businesses').insert(business);
  res.json({ business: { id: business.id, name: business.name, ownerEmail: business.owner_email } });
});

router.delete('/admin/businesses/:id', adminAuth, async (req, res) => {
  const db = getDb();
  const { data: business } = await db.from('businesses').select('*').eq('id', req.params.id).single();
  if (!business) return res.status(404).json({ error: 'Business not found' });
  if (business.is_demo) return res.status(400).json({ error: 'The demo account cannot be removed' });
  const id = business.id;
  await db.from('customers').delete().eq('business_id', id);
  await db.from('requests').delete().eq('business_id', id);
  await db.from('reviews').delete().eq('business_id', id);
  await db.from('feedback').delete().eq('business_id', id);
  await db.from('activities').delete().eq('business_id', id);
  await db.from('pending_sends').delete().eq('business_id', id);
  await db.from('review_summaries').delete().eq('business_id', id);
  await db.from('sessions').delete().eq('business_id', id);
  await db.from('businesses').delete().eq('id', id);
  res.json({ ok: true });
});

// --- Admin: invite-by-email ---
router.post('/admin/invites', adminAuth, async (req, res) => {
  const db = getDb();
  const { email, businessName } = req.body || {};
  if (!email || !String(email).trim()) return res.status(400).json({ error: 'email is required' });
  const em = String(email).trim().toLowerCase();
  const { data: existing } = await db.from('invited_emails').select('*').eq('email', em).single();
  if (existing && !existing.used) return res.status(409).json({ error: 'Email already invited and unused' });
  const row = { id: newId('inv'), email: em, business_name: businessName ? String(businessName).trim() : '', invited_at: new Date().toISOString(), used: false };
  await db.from('invited_emails').insert(row);
  res.json({ invite: row });
});

router.get('/admin/invites', adminAuth, async (req, res) => {
  const db = getDb();
  const { data } = await db.from('invited_emails').select('*').order('invited_at', { ascending: false });
  res.json({ invites: data || [] });
});

router.get('/admin/requests', adminAuth, async (req, res) => {
  const db = getDb();
  const { data } = await db.from('businesses').select('*').eq('approval_status', 'pending_approval').eq('google_connected', true).order('created_at', { ascending: false });
  const list = (data || []).map(b => ({ id: b.id, name: b.name, ownerEmail: b.owner_email, googleAccountEmail: b.google_account_email, googleConnected: !!b.google_connected, createdAt: b.created_at, approvalStatus: b.approval_status }));
  res.json({ requests: list });
});

router.post('/admin/businesses/:id/approve', adminAuth, async (req, res) => {
  const db = getDb();
  const { data: b } = await db.from('businesses').select('*').eq('id', req.params.id).single();
  if (!b) return res.status(404).json({ error: 'Business not found' });
  await db.from('businesses').update({ approval_status: 'approved', approved_at: new Date().toISOString(), rejected_at: null }).eq('id', req.params.id);
  (async () => {
    try {
      const biz = await getBusiness(req.params.id);
      if (biz?.googleConnected) {
        await syncGoogleReviewsForBusiness(biz, { classifyNegative: classifyOneReview });
      }
      await runFirstClusteringForBusiness(req.params.id);
    } catch (e) { console.error('first-run AI failed (retry on cron):', e.message); }
  })();
  res.json({ ok: true });
});

router.post('/admin/businesses/:id/reject', adminAuth, async (req, res) => {
  const db = getDb();
  const { data: b } = await db.from('businesses').select('*').eq('id', req.params.id).single();
  if (!b) return res.status(404).json({ error: 'Business not found' });
  await db.from('businesses').update({ approval_status: 'rejected', rejected_at: new Date().toISOString(), approved_at: null }).eq('id', req.params.id);
  res.json({ ok: true });
});

// --- Public QR review page (no login) ---
// Owners print a QR code linking to /r/:businessId. Customers rate their visit; everyone can reach
// the Google review link (Google forbids hiding it from unhappy customers), and unhappy customers
// can also send private feedback straight to the owner.
async function getPublicBusiness(id) {
  const biz = await getBusiness(String(id || '').slice(0, 80));
  if (!biz) return null;
  if (!biz.isDemo && biz.approvalStatus !== 'approved') return null;
  return biz;
}

router.get('/public/b/:id', async (req, res) => {
  const biz = await getPublicBusiness(req.params.id);
  if (!biz) return res.status(404).json({ error: 'This review page is not available' });
  res.set('Cache-Control', 'public, max-age=300');
  res.json({
    name: biz.name,
    category: biz.category,
    address: biz.address || '',
    googleReviewLink: biz.googleReviewLink || '',
  });
});

router.post('/public/b/:id/feedback', publicFeedbackRateLimiter, async (req, res) => {
  const biz = await getPublicBusiness(req.params.id);
  if (!biz) return res.status(404).json({ error: 'This review page is not available' });
  const rating = Math.round(Number(req.body?.rating));
  if (!(rating >= 1 && rating <= 5)) return res.status(400).json({ error: 'Choose a rating from 1 to 5' });
  const text = sanitizeShortText(req.body?.text, 2000);
  const name = sanitizeShortText(req.body?.name, 80) || 'QR visitor';
  const rawPhone = sanitizeShortText(req.body?.phone, 30);
  const phone = rawPhone ? (normalizePhone(rawPhone) || rawPhone) : '';
  const db = getDb();
  const now = new Date().toISOString();

  if (rating >= 4 && !text) {
    await recordActivity(biz.id, { type: 'qr_positive', customerName: name, phone, message: `${rating}★ via QR — sent to Google`, status: 'Positive' });
    return res.json({ ok: true, googleReviewLink: biz.googleReviewLink || '' });
  }

  const type = rating >= 4 ? 'suggestion' : 'complaint';
  const fbId = newId('fb_qr');
  await db.from('feedback').insert({
    id: fbId, business_id: biz.id, customer_id: null, customer_name: name, phone,
    complaint: text || `${rating}★ rating (no comment)`, type, created_at: now, submitted_at: now,
  });
  await recordActivity(biz.id, {
    type: type === 'complaint' ? 'complaint' : 'suggestion',
    customerName: name, phone, message: `${rating}★ via QR: ${text || '(no comment)'}`,
    status: type === 'complaint' ? 'Complaint' : 'Suggestion',
  });
  if (text) {
    const reviewId = `rev_${fbId}`;
    await db.from('reviews').insert({ id: reviewId, business_id: biz.id, customer_id: null, customer_name: name, rating, text, source: 'internal', created_at: now, is_read: false });
    classifyOneReview(biz.id, { id: reviewId, rating, text, complaint: text, source: 'internal', kind: type })
      .catch((e) => console.error('classify QR feedback failed (cron will retry):', e.message));
  }
  res.json({ ok: true, googleReviewLink: biz.googleReviewLink || '' });
});

// --- Public signup (replaces admin creates password) ---
router.post('/signup', signupRateLimiter, async (req, res) => {
  const db = getDb();
  const { email, password, businessName } = req.body || {};
  if (!email || !password) return res.status(400).json({ error: 'email and password are required' });
  const pwErr = validatePassword(password);
  if (pwErr) return res.status(400).json({ error: pwErr });
  const em = String(email).trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em) || em.length > 254) return res.status(400).json({ error: 'Enter a valid email address' });
  const { data: existingBiz } = await db.from('businesses').select('*').eq('owner_email', em).maybeSingle();
  if (existingBiz) return res.status(409).json({ error: 'An account with that email already exists' });
  // check invited_emails
  const { data: invite } = await db.from('invited_emails').select('*').eq('email', em).eq('used', false).single();
  if (inviteOnlySignup() && !invite) {
    return res.status(403).json({ error: 'Sign-up is invite-only. Contact your Revsy representative to get access.' });
  }
  let preApproved = false;
  if (invite) {
    preApproved = true;
    await db.from('invited_emails').update({ used: true }).eq('id', invite.id);
  }
  const templates = defaultMessageTemplates('restaurant');
  const business = {
    id: newId('biz'), name: sanitizeShortText(businessName, 120) || em.split('@')[0], owner_email: em, password: hashPassword(password), is_demo: false,
    google_review_link: '', feedback_link: '', address: '', phone: '', description: '',
    message_template: templates.gate, message_templates: templates, delay_seconds: 1800, demo_mode: false, subscription_status: 'trial', created_at: new Date().toISOString(),
    reviews_received: 0, place_id: '', whatsapp_bsp: '', whatsapp_api_key: '', whatsapp_phone_number_id: '', whatsapp_status: 'not_connected',
    google_access_token: null, google_refresh_token: null, google_token_expires_at: null, google_connected: false, google_account_email: null, onboarding_completed: false,
    approval_status: 'pending_approval', pre_approved: preApproved, approved_at: null, rejected_at: null,
    category: 'restaurant', category_set: false,
  };
  // if pre-approved, we will approve after Google connect, not immediately - keep pending for now, but mark pre_approved
  await db.from('businesses').insert(business);
  const token = newToken();
  await db.from('sessions').insert({ token, business_id: business.id, created_at: new Date().toISOString() });
  const mapped = await getBusiness(business.id);
  res.json({ token, business: publicBusiness(mapped) });
});

router.put('/admin/businesses/:id/whatsapp', adminAuth, async (req, res) => {
  const db = getDb();
  const { data: business } = await db.from('businesses').select('*').eq('id', req.params.id).single();
  if (!business) return res.status(404).json({ error: 'Business not found' });
  const { bsp, apiKey, phoneNumberId, status, campaignName } = req.body || {};
  const updates = {};
  if (typeof apiKey === 'string' && apiKey.trim()) updates.whatsapp_api_key = apiKey.trim();
  if (typeof phoneNumberId === 'string') updates.whatsapp_phone_number_id = phoneNumberId.trim();
  if (typeof bsp === 'string' || typeof campaignName === 'string') {
    const provider = typeof bsp === 'string' ? bsp.trim() : (business.whatsapp_bsp || '').split('::')[0];
    const campaign = typeof campaignName === 'string' ? campaignName.trim() : ((business.whatsapp_bsp || '').split('::')[1] || '');
    updates.whatsapp_bsp = campaign ? `${provider}::${campaign}` : provider;
  }
  updates.whatsapp_status = status || (apiKey ? 'connected' : (business.whatsapp_status || 'not_connected'));
  await db.from('businesses').update(updates).eq('id', req.params.id);
  res.json({ whatsapp: { bsp: updates.whatsapp_bsp || business.whatsapp_bsp, status: updates.whatsapp_status, phoneNumberId: updates.whatsapp_phone_number_id || business.whatsapp_phone_number_id } });
});

router.put('/admin/businesses/:id/google', adminAuth, async (req, res) => {
  const db = getDb();
  const { data: business } = await db.from('businesses').select('*').eq('id', req.params.id).single();
  if (!business) return res.status(404).json({ error: 'Business not found' });
  const { placeId, googleReviewLink } = req.body || {};
  const updates = {};
  if (typeof placeId === 'string') updates.place_id = placeId.trim();
  if (typeof googleReviewLink === 'string' && googleReviewLink.trim()) updates.google_review_link = googleReviewLink.trim();
  if (Object.keys(updates).length > 0) await db.from('businesses').update(updates).eq('id', req.params.id);
  res.json({ placeId: updates.place_id || business.place_id, googleReviewLink: updates.google_review_link || business.google_review_link });
});

router.post('/reset-db', auth, async (req, res) => {
  if (isProduction() || process.env.ENABLE_RESET_DB !== 'true') {
    return res.status(404).json({ error: 'Not found' });
  }
  const db = getDb();
  const fresh = (await import('./db.js')).buildSeedExport();
  // Clear all tables and reseed
  await db.from('activities').delete().neq('id', '__never_match__');
  await db.from('pending_sends').delete().neq('id', '__never_match__');
  await db.from('feedback').delete().neq('id', '__never_match__');
  await db.from('reviews').delete().neq('id', '__never_match__');
  await db.from('requests').delete().neq('id', '__never_match__');
  await db.from('customers').delete().neq('id', '__never_match__');
  await db.from('sessions').delete().neq('token', '__never_match__');
  await db.from('businesses').delete().neq('id', '__never_match__');

  for (const b of fresh.businesses) await db.from('businesses').insert(toBusinessRow(b));
  for (const c of fresh.customers) await db.from('customers').insert(toCustomerRow(c));
  for (const r of fresh.requests) await db.from('requests').insert(toRequestRow(r));
  for (const r of fresh.reviews) await db.from('reviews').insert(toReviewRow(r));
  for (const f of fresh.feedback) await db.from('feedback').insert(toFeedbackRow(f));
  for (const a of fresh.activities) await db.from('activities').insert(toActivityRow(a));

  resumeScheduledSends();
  res.json({ ok: true });
});

function toBusinessRow(obj) {
  return { id: obj.id, name: obj.name, owner_email: obj.ownerEmail, password: obj.passwordHash, is_demo: obj.isDemo, google_review_link: obj.googleReviewLink, feedback_link: obj.feedbackLink, address: obj.address, phone: obj.phone, description: obj.description, message_template: obj.messageTemplate, delay_seconds: obj.delaySeconds, demo_mode: obj.demoMode, subscription_status: obj.subscriptionStatus, created_at: obj.createdAt, place_id: obj.placeId, whatsapp_bsp: obj.whatsapp?.bsp || '', whatsapp_api_key: obj.whatsapp?.apiKey || '', whatsapp_phone_number_id: obj.whatsapp?.phoneNumberId || '', whatsapp_status: obj.whatsapp?.status || 'not_connected', reviews_received: obj.reviewsReceived || 0, google_access_token: obj.googleAccessToken || null, google_refresh_token: obj.googleRefreshToken || null, google_token_expires_at: obj.googleTokenExpiresAt || null, google_connected: !!obj.googleConnected, google_account_email: obj.googleAccountEmail || null, onboarding_completed: !!obj.onboardingCompleted, approval_status: obj.approvalStatus || 'pending_approval', pre_approved: !!obj.preApproved, approved_at: obj.approvedAt || null, rejected_at: obj.rejectedAt || null, category: obj.category === 'gym' ? 'gym' : 'restaurant', category_set: !!obj.categorySet };
}
function toCustomerRow(obj) {
  return { id: obj.id, business_id: obj.businessId, name: obj.name, phone: obj.phone, custom_message: obj.customMessage || '', stage: obj.stage || 'to_send', sentiment: obj.sentiment || null, complaint: obj.complaint || '', created_at: obj.createdAt, last_request_at: obj.lastRequestAt, last_request_status: obj.lastRequestStatus, wa_delivery_status: obj.waDeliveryStatus || null };
}
function toRequestRow(obj) {
  return { id: obj.id, business_id: obj.businessId, customer_id: obj.customerId, customer_name: obj.customerName, phone: obj.phone, message: obj.message, status: obj.status, reaction: obj.reaction || null, feedback_text: obj.feedbackText || null, created_at: obj.createdAt, sent_at: obj.sentAt, opened_at: obj.openedAt, reviewed_at: obj.reviewedAt };
}
function toReviewRow(obj) {
  return { id: obj.id, business_id: obj.businessId, customer_id: obj.customerId, customer_name: obj.customerName, rating: obj.rating, text: obj.text || '', source: obj.source || 'internal', google_review_id: obj.googleReviewId || null, request_id: obj.requestId, sent_at: obj.sentAt, created_at: obj.createdAt, is_read: !!obj.isRead, ai_flag: obj.aiFlag || null, ai_issue_id: obj.aiIssueId || null };
}
function toFeedbackRow(obj) {
  return { id: obj.id, business_id: obj.businessId, customer_id: obj.customerId, customer_name: obj.customerName, phone: obj.phone, complaint: obj.complaint || '', type: obj.type === 'suggestion' ? 'suggestion' : 'complaint', google_review_id: obj.googleReviewId || null, created_at: obj.createdAt, submitted_at: obj.submittedAt || null };
}
function toActivityRow(obj) {
  return { id: obj.id, business_id: obj.businessId, type: obj.type, customer_name: obj.customerName, phone: obj.phone, message: obj.message, status: obj.status, created_at: obj.createdAt };
}

export default router;
