// Serves the built client + real API routes on an in-memory DB, for screenshots/manual QA.
// Usage: npm run build && node server/test/dev-fake-server.mjs  (port 4100)
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { createFakeSupabase } from './fake-supabase.mjs';
import { __setDbForTests, hashPassword } from '../src/db.js';

process.env.QUIET_HOURS = 'off';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fake = createFakeSupabase();
__setDbForTests(fake);
const now = Date.now();
const iso = (ms) => new Date(now - ms).toISOString();
fake.store.tables.businesses = [{
  id: 'biz_smash', name: 'Smash Bros', owner_email: 'owner@business.com', password: hashPassword('demo1234567'),
  is_demo: false, google_review_link: 'https://g.page/r/smash-bros/review', feedback_link: '',
  address: 'SCF 29, Bhai Randhir Singh Nagar, Ludhiana', phone: '', description: '',
  message_template: '', message_templates: {}, delay_seconds: 1800, demo_mode: false, subscription_status: 'active',
  created_at: iso(86400000 * 60), reviews_received: 3, place_id: '', whatsapp_bsp: 'Meta Cloud', whatsapp_api_key: 'k',
  whatsapp_phone_number_id: 'pn', whatsapp_status: 'connected', google_connected: true, onboarding_completed: true,
  approval_status: 'approved', category: 'restaurant', category_set: true, message_flow_mode: 'single',
}];
fake.store.tables.sessions = [{ token: 'devtoken', business_id: 'biz_smash', created_at: new Date().toISOString() }];
const cust = (id, name, phone, stage, wa_step, extra = {}) => ({ id, business_id: 'biz_smash', name, phone, custom_message: '', stage, sentiment: null, complaint: '', created_at: iso(3600000 * Number(id.slice(-1))), last_request_at: iso(3600000), last_request_status: 'Sent', wa_step, wa_history: [], wa_delivery_status: 'delivered', ...extra });
fake.store.tables.customers = [
  cust('c1', 'Aarav Sharma', '+919876543210', 'sent', 'awaiting_sentiment'),
  cust('c2', 'Priya Nair', '+919812345678', 'positive', 'done', { sentiment: 'positive' }),
  cust('c3', 'Karan Singh', '+919800011122', 'negative', 'done', { sentiment: 'negative', complaint: 'Fries were cold' }),
  cust('c4', 'Neha Joshi', '+919811122233', 'sent', 'opted_out'),
];
const { default: router } = await import('../src/routes.js');
const app = express();
app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));
app.use('/api', router);
const dist = path.join(__dirname, '..', '..', 'client', 'dist');
app.use(express.static(dist));
app.get('*', (_req, res) => res.sendFile(path.join(dist, 'index.html')));
app.listen(4100, () => console.log('fake dev server on http://localhost:4100'));
