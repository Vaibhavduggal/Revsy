-- Fixes found in the December 2026 review.
--
-- 1. The default "single message" WhatsApp flow writes wa_step = 'awaiting_single_reply', but the
--    original check constraint did not allow it, so those customer updates were silently rejected.
-- 2. Adds 'opted_out' so customers who reply STOP are never messaged again.
alter table public.customers drop constraint if exists customers_wa_step_check;
alter table public.customers
  add constraint customers_wa_step_check
  check (wa_step in (
    'idle',
    'awaiting_sentiment',
    'awaiting_single_reply',
    'awaiting_happy_detail',
    'awaiting_complaint',
    'done',
    'opted_out'
  ));

-- Speeds up the per-business duplicate / opt-out check when adding customers.
create index if not exists customers_business_id_phone_idx on public.customers (business_id, phone);

-- Public QR feedback is stored without a customer; make that explicit.
alter table public.feedback alter column customer_id drop not null;
