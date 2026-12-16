import { getDb, getBusiness, mapCustomer } from './db.js';
import { recordActivity } from './auth.js';
import { sendBusinessWhatsApp } from './whatsapp.js';
import { classifyOneReview } from './ai.js';
import {
  getCopy,
  SUGGESTION_THANKS,
  renderBusinessTemplate,
  resolveMessageTemplates,
} from './categoryCopy.js';
import { detectSentimentReply, isNoComplaintReply, phoneTail, shouldAdvanceDelivery } from './sentimentFlow.js';
import { isOptOutReply } from './phone.js';

const OPT_OUT_CONFIRMATION = 'You have been unsubscribed and will not receive more messages from us. Thank you!';

function newId(prefix) {
  return `${prefix}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
}

function historyOf(customer) {
  return Array.isArray(customer.waHistory) ? [...customer.waHistory] : [];
}

async function persistCustomer(customerId, patch, history) {
  const db = getDb();
  const updates = { ...patch };
  if (history) updates.wa_history = history;
  await db.from('customers').update(updates).eq('id', customerId);
}

async function deliver(business, { phone, message, customerName }) {
  try {
    return await sendBusinessWhatsApp(business, { phone, message, customerName, session: true });
  } catch (e) {
    return { ok: false, error: e.message, simulated: !business.whatsapp?.apiKey };
  }
}

async function saveFeedback({ business, customer, text, type }) {
  const db = getDb();
  const now = new Date().toISOString();
  const id = `fb_${type}_${customer.id}_${Date.now()}`;
  await db.from('feedback').insert({
    id,
    business_id: business.id,
    customer_id: customer.id,
    customer_name: customer.name,
    phone: customer.phone,
    complaint: text,
    type,
    created_at: now,
    submitted_at: now,
  });
  return { id, type, complaint: text, createdAt: now, customerName: customer.name, phone: customer.phone };
}

async function feedComplaintToAi(business, customer, text, feedbackId) {
  const db = getDb();
  const now = new Date().toISOString();
  const reviewId = `rev_fb_${feedbackId}`;
  const review = {
    id: reviewId,
    business_id: business.id,
    customer_id: customer.id,
    customer_name: customer.name,
    rating: 2,
    text,
    source: 'internal',
    created_at: now,
    is_read: false,
  };
  await db.from('reviews').insert(review);
  try {
    await classifyOneReview(business.id, { id: reviewId, rating: 2, text, complaint: text, source: 'internal', kind: 'complaint' });
  } catch (e) {
    console.error('classify complaint failed (will retry on cron):', e.message);
  }
}

async function feedSuggestionToAi(business, customer, text, feedbackId) {
  const db = getDb();
  const now = new Date().toISOString();
  const reviewId = `rev_fb_${feedbackId}`;
  const review = {
    id: reviewId,
    business_id: business.id,
    customer_id: customer.id,
    customer_name: customer.name,
    rating: 5,
    text,
    source: 'internal',
    created_at: now,
    is_read: false,
  };
  await db.from('reviews').insert(review);
  try {
    await classifyOneReview(business.id, { id: reviewId, rating: 5, text, source: 'internal', kind: 'suggestion' });
  } catch (e) {
    console.error('classify suggestion failed (will retry on cron):', e.message);
  }
}

async function markOpened(customer) {
  const db = getDb();
  const { data: reqData } = await db
    .from('requests')
    .select('*')
    .eq('customer_id', customer.id)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (reqData) {
    const updates = {};
    if (!reqData.opened_at) updates.opened_at = new Date().toISOString();
    if (reqData.status === 'Sent' || reqData.status === 'Scheduled') updates.status = 'Opened';
    if (Object.keys(updates).length) await db.from('requests').update(updates).eq('id', reqData.id);
  }
}

export async function applyDeliveryStatus(phone, status, { businessIds } = {}) {
  const customer = await findCustomerForInbound(phone, { businessIds });
  if (!customer) return null;
  if (!shouldAdvanceDelivery(customer.waDeliveryStatus, status)) return { ok: true, skipped: true, customerId: customer.id };
  await persistCustomer(customer.id, { wa_delivery_status: status });
  return { ok: true, customerId: customer.id, status };
}

function pickBestMatch(matches) {
  if (!matches.length) return null;
  const ts = (c) => new Date(c.lastRequestAt || c.createdAt || 0).getTime();
  const sorted = [...matches].sort((a, b) => ts(b) - ts(a));
  // Prefer a customer mid-conversation; otherwise the one messaged most recently.
  return sorted.find((c) => c.waStep && !['idle', 'done', 'opted_out'].includes(c.waStep)) || sorted[0];
}

/**
 * Match an inbound WhatsApp number to a customer.
 * - Scoped to `businessIds` when the webhook tells us which business number received it
 *   (Meta Cloud: metadata.phone_number_id), so a customer of two businesses is never mixed up.
 * - Otherwise picks the customer most recently messaged, which is the business they are replying to.
 */
export async function findCustomerForInbound(phone, { businessIds } = {}) {
  const db = getDb();
  const tail = phoneTail(phone);
  if (!tail) return null;
  const scope = (q) => (Array.isArray(businessIds) && businessIds.length ? q.in('business_id', businessIds) : q);

  // Fast path: numbers stored normalised (all new customers) end with the 10-digit tail.
  const { data: direct } = await scope(db.from('customers').select('*').like('phone', `%${tail}`)).limit(50);
  let matches = (direct || []).map(mapCustomer).filter((c) => phoneTail(c.phone) === tail);

  if (!matches.length) {
    // Legacy rows may contain spaces/dashes ("98765 43210"); scan recent conversations.
    const { data } = await scope(db.from('customers').select('*'))
      .order('last_request_at', { ascending: false, nullsFirst: false })
      .limit(2000);
    matches = (data || []).map(mapCustomer).filter((c) => phoneTail(c.phone) === tail);
  }
  return pickBestMatch(matches);
}

async function handleOptOut(business, customer, history, { skipSend }) {
  const db = getDb();
  history.push({ from: 'business', type: 'text', text: OPT_OUT_CONFIRMATION, at: new Date().toISOString() });
  const { error } = await db.from('customers').update({ wa_step: 'opted_out', wa_history: history }).eq('id', customer.id);
  if (error) {
    // Migration 20261216120000 not applied yet: still stop the conversation.
    console.error('[revsy] opt-out wa_step update failed — apply latest migration:', error.message);
    await persistCustomer(customer.id, { wa_step: 'done' }, history);
  }
  await db.from('pending_sends').update({ status: 'cancelled', error: 'Customer opted out' })
    .eq('customer_id', customer.id).eq('status', 'pending');
  await recordActivity(business.id, {
    type: 'opted_out',
    customerName: customer.name,
    phone: customer.phone,
    message: 'Replied STOP — will not be messaged again',
    status: 'Opted out',
  });
  if (!skipSend) await deliver(business, { phone: customer.phone, message: OPT_OUT_CONFIRMATION, customerName: customer.name });
  return { step: 'opted_out', optedOut: true, replies: [OPT_OUT_CONFIRMATION], history };
}

async function handleSingleMessageInbound(business, customer, text, { skipSend, templates, history }) {
  const trimmed = String(text || '').trim();
  if (!trimmed) {
    await persistCustomer(customer.id, { stage: 'opened' }, history);
    return { step: customer.waStep, replies: [], history };
  }

  const sentiment = detectSentimentReply(trimmed);
  const negative = sentiment === 'negative' || /\b(bad|terrible|awful|worst|disappoint|angry|refund|never again)\b/i.test(trimmed);

  if (negative) {
    const fb = await saveFeedback({ business, customer, text: trimmed, type: 'complaint' });
    await persistCustomer(customer.id, {
      wa_step: 'done',
      stage: 'negative',
      sentiment: 'negative',
      complaint: trimmed,
    }, history);
    await recordActivity(business.id, {
      type: 'complaint',
      customerName: customer.name,
      phone: customer.phone,
      message: trimmed,
      status: 'Complaint',
    });
    await feedComplaintToAi(business, customer, trimmed, fb.id);
    const thanks = 'Thank you — your feedback was sent to the owner privately. We\'ll work on fixing this.';
    if (!skipSend) await deliver(business, { phone: customer.phone, message: thanks, customerName: customer.name });
    return { step: 'done', sentiment: 'negative', complaint: fb, replies: [thanks], history };
  }

  const fb = await saveFeedback({ business, customer, text: trimmed, type: 'suggestion' });
  await persistCustomer(customer.id, {
    wa_step: 'done',
    stage: 'positive',
    sentiment: 'positive',
    complaint: trimmed,
  }, history);
  await recordActivity(business.id, {
    type: 'suggestion',
    customerName: customer.name,
    phone: customer.phone,
    message: trimmed,
    status: 'Suggestion',
  });
  await feedSuggestionToAi(business, customer, trimmed, fb.id);
  const thanks = SUGGESTION_THANKS;
  if (!skipSend) await deliver(business, { phone: customer.phone, message: thanks, customerName: customer.name });
  return { step: 'done', sentiment: 'positive', suggestion: fb, replies: [thanks], history };
}

export async function handleCustomerInbound(business, customer, text, { skipSend = false } = {}) {
  const copy = getCopy(business.category);
  const templates = resolveMessageTemplates(business);
  const history = historyOf(customer);
  history.push({ from: 'customer', type: 'text', text, at: new Date().toISOString() });

  if (customer.waStep === 'opted_out') {
    await persistCustomer(customer.id, {}, history);
    return { step: 'opted_out', ignored: true, replies: [], history };
  }
  if (isOptOutReply(text)) {
    return handleOptOut(business, customer, history, { skipSend });
  }

  const flowMode = business.messageFlowMode || 'single';
  let step = customer.waStep || 'idle';
  if (flowMode === 'single') {
    // In single-message mode the first message already contains the review link, so any reply
    // (including from customers created as 'awaiting_sentiment') is free-text feedback.
    if (step === 'idle' || step === 'awaiting_sentiment') {
      step = 'awaiting_single_reply';
    }
    if (step === 'awaiting_single_reply' || step === 'done') {
      if (step === 'done') {
        await persistCustomer(customer.id, {}, history);
        return { step: 'done', ignored: true, replies: [], history };
      }
      return handleSingleMessageInbound(business, customer, text, { skipSend, templates, history });
    }
  }

  if (step === 'idle' && (customer.stage === 'sent' || customer.stage === 'opened' || customer.stage === 'to_send')) {
    step = 'awaiting_sentiment';
  }

  const replies = [];
  const pushBiz = (message, type = 'text') => {
    history.push({ from: 'business', type, text: message, at: new Date().toISOString() });
    replies.push(message);
  };

  await markOpened(customer);

  if (step === 'awaiting_sentiment' || step === 'idle') {
    const sentiment = detectSentimentReply(text);
    if (!sentiment) {
      const hint = 'Please reply 1 for 😊 or 2 for 😞 so we know how your experience was.';
      pushBiz(hint);
      await persistCustomer(customer.id, { wa_step: 'awaiting_sentiment', stage: 'opened' }, history);
      if (!skipSend) await deliver(business, { phone: customer.phone, message: hint, customerName: customer.name });
      return { step: 'awaiting_sentiment', sentiment: null, replies, history };
    }

    const db = getDb();
    const { data: reqData } = await db
      .from('requests')
      .select('id')
      .eq('customer_id', customer.id)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (reqData) await db.from('requests').update({ reaction: sentiment }).eq('id', reqData.id);

    if (sentiment === 'positive') {
      const happyFollowup = renderBusinessTemplate(templates.happyFollowup, business, customer);
      pushBiz(happyFollowup);
      await persistCustomer(customer.id, {
        wa_step: 'awaiting_happy_detail',
        stage: 'positive',
        sentiment: 'positive',
      }, history);
      await recordActivity(business.id, {
        type: 'positive_reply',
        customerName: customer.name,
        phone: customer.phone,
        message: happyFollowup,
        status: 'Positive',
      });
      if (!skipSend) await deliver(business, { phone: customer.phone, message: happyFollowup, customerName: customer.name });
      return { step: 'awaiting_happy_detail', sentiment, replies, history };
    }

    const sadFollowup = renderBusinessTemplate(templates.sadFollowup, business, customer);
    pushBiz(sadFollowup);
    await persistCustomer(customer.id, {
      wa_step: 'awaiting_complaint',
      stage: 'negative',
      sentiment: 'negative',
    }, history);
    await recordActivity(business.id, {
      type: 'negative_reply',
      customerName: customer.name,
      phone: customer.phone,
      message: sadFollowup,
      status: 'Negative',
    });
    if (!skipSend) await deliver(business, { phone: customer.phone, message: sadFollowup, customerName: customer.name });
    return { step: 'awaiting_complaint', sentiment, replies, history };
  }

  if (step === 'awaiting_happy_detail') {
    if (isNoComplaintReply(text)) {
      const ask = renderBusinessTemplate(templates.googleAsk, business, customer);
      pushBiz(ask, 'link');
      await persistCustomer(customer.id, {
        wa_step: 'done',
        stage: 'positive',
        sentiment: 'positive',
      }, history);
      await recordActivity(business.id, {
        type: 'google_link_sent',
        customerName: customer.name,
        phone: customer.phone,
        message: ask,
        status: 'Positive',
      });
      if (!skipSend) await deliver(business, { phone: customer.phone, message: ask, customerName: customer.name });
      return { step: 'done', sentiment: 'positive', googleLinkSent: true, replies, history };
    }

    const fb = await saveFeedback({ business, customer, text, type: 'suggestion' });
    pushBiz(SUGGESTION_THANKS);
    await persistCustomer(customer.id, {
      wa_step: 'done',
      stage: 'positive',
      sentiment: 'positive',
      complaint: text,
    }, history);
    await recordActivity(business.id, {
      type: 'suggestion',
      customerName: customer.name,
      phone: customer.phone,
      message: text,
      status: 'Suggestion',
    });
    await feedSuggestionToAi(business, customer, text, fb.id);
    if (!skipSend) await deliver(business, { phone: customer.phone, message: SUGGESTION_THANKS, customerName: customer.name });
    return { step: 'done', sentiment: 'positive', suggestion: fb, googleLinkSent: false, replies, history };
  }

  if (step === 'awaiting_complaint') {
    const fb = await saveFeedback({ business, customer, text, type: 'complaint' });
    await persistCustomer(customer.id, {
      wa_step: 'done',
      stage: 'negative',
      sentiment: 'negative',
      complaint: text,
    }, history);
    await recordActivity(business.id, {
      type: 'complaint',
      customerName: customer.name,
      phone: customer.phone,
      message: text,
      status: 'Complaint',
    });
    await feedComplaintToAi(business, customer, text, fb.id);
    return { step: 'done', sentiment: 'negative', complaint: fb, googleLinkSent: false, replies, history };
  }

  await persistCustomer(customer.id, {}, history);
  return { step, ignored: true, replies, history, copy };
}

export async function handleInboundText(phone, text, { businessIds } = {}) {
  const customer = await findCustomerForInbound(phone, { businessIds });
  if (!customer) return { ok: false, error: 'No matching member/customer' };
  const business = await getBusiness(customer.businessId);
  if (!business) return { ok: false, error: 'Business not found' };
  const result = await handleCustomerInbound(business, customer, text);
  return { ok: true, customerId: customer.id, businessId: business.id, ...result };
}
