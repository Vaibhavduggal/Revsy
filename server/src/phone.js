/**
 * Phone helpers, opt-out detection and quiet hours.
 * Pure functions with no DB access, so they can be unit-tested (see server/phone-unit.mjs).
 */

/**
 * Normalise a phone number to E.164-ish "+<digits>". Defaults to India (+91).
 * Returns null if the number is clearly invalid.
 *   "98765 43210"      -> "+919876543210"
 *   "098765 43210"     -> "+919876543210"  (leading trunk 0)
 *   "+91 98765-43210"  -> "+919876543210"
 *   "919876543210"     -> "+919876543210"
 *   "+1 415 555 0100"  -> "+14155550100"
 */
export function normalizePhone(raw, defaultCountry = '91') {
  const s = String(raw || '').trim();
  if (!s) return null;
  const hasPlus = s.startsWith('+') || s.startsWith('00');
  let digits = s.replace(/\D/g, '');
  if (s.startsWith('00')) digits = digits.slice(2);
  if (!digits) return null;

  if (hasPlus) {
    if (digits.length < 8 || digits.length > 15) return null;
    if (digits.startsWith('91') && !isValidIndianMobile(digits.slice(2))) return null;
    return `+${digits}`;
  }
  if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  if (digits.length === 10) {
    if (defaultCountry === '91' && !isValidIndianMobile(digits)) return null;
    return `+${defaultCountry}${digits}`;
  }
  if (digits.length === 12 && digits.startsWith('91')) {
    return isValidIndianMobile(digits.slice(2)) ? `+${digits}` : null;
  }
  if (digits.length >= 11 && digits.length <= 15) return `+${digits}`;
  return null;
}

/** Indian mobile numbers are 10 digits starting with 6-9. */
export function isValidIndianMobile(ten) {
  return /^[6-9]\d{9}$/.test(String(ten || ''));
}

/** Last 10 digits, used to match inbound WhatsApp numbers to stored customers. */
export function phoneTail(phone) {
  return String(phone || '').replace(/\D/g, '').slice(-10);
}

const OPT_OUT = /^\s*(stop|stop all|unsubscribe|opt[\s-]?out|cancel|end|quit|don'?t message|do not message|band karo|mat bhejo)\s*[.!]*\s*$/i;

/** True when an inbound reply is an opt-out request (WhatsApp policy requires honouring these). */
export function isOptOutReply(text) {
  return OPT_OUT.test(String(text || ''));
}

/**
 * Quiet hours: never message customers late at night. Default 21:00-09:00 in Asia/Kolkata;
 * override with QUIET_HOURS="21-9" (or "off") and QUIET_HOURS_TZ.
 */
export function quietHoursConfig(env = process.env) {
  const raw = String(env.QUIET_HOURS || '21-9').trim().toLowerCase();
  const tz = String(env.QUIET_HOURS_TZ || 'Asia/Kolkata');
  if (raw === 'off' || raw === 'none' || raw === '0') return null;
  const m = raw.match(/^(\d{1,2})\s*-\s*(\d{1,2})$/);
  if (!m) return { start: 21, end: 9, tz };
  return { start: Number(m[1]) % 24, end: Number(m[2]) % 24, tz };
}

function hourInTz(date, tz) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: 'numeric', minute: 'numeric', hourCycle: 'h23' })
    .formatToParts(date);
  const h = Number(parts.find((p) => p.type === 'hour')?.value || 0);
  const min = Number(parts.find((p) => p.type === 'minute')?.value || 0);
  return { h, min };
}

export function isQuietTime(date = new Date(), cfg = quietHoursConfig()) {
  if (!cfg || cfg.start === cfg.end) return false;
  const { h } = hourInTz(date, cfg.tz);
  return cfg.start > cfg.end ? (h >= cfg.start || h < cfg.end) : (h >= cfg.start && h < cfg.end);
}

/**
 * If `date` falls inside quiet hours, return the moment quiet hours end (on the hour, plus up to
 * 15 min of spread so a big batch does not all fire in the same second). Otherwise return `date`.
 */
export function nextAllowedSendTime(date = new Date(), cfg = quietHoursConfig(), jitterMs = Math.floor(Math.random() * 15 * 60 * 1000)) {
  if (!isQuietTime(date, cfg)) return date;
  const { h, min } = hourInTz(date, cfg.tz);
  let hoursUntilEnd = (cfg.end - h + 24) % 24;
  if (hoursUntilEnd === 0) hoursUntilEnd = 24;
  const ms = hoursUntilEnd * 3600000 - min * 60000 - date.getSeconds() * 1000 - date.getMilliseconds();
  return new Date(date.getTime() + ms + jitterMs);
}
