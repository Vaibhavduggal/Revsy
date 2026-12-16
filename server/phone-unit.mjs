// Unit tests for phone normalisation, opt-out detection and quiet hours. Run: node server/phone-unit.mjs
import { normalizePhone, phoneTail, isOptOutReply, isQuietTime, nextAllowedSendTime } from './src/phone.js';

let failed = 0;
function eq(actual, expected, msg) {
  if (actual === expected) console.log('ok -', msg);
  else { failed += 1; console.log(`FAIL - ${msg}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`); }
}

eq(normalizePhone('98765 43210'), '+919876543210', '10-digit Indian mobile');
eq(normalizePhone('098765 43210'), '+919876543210', 'leading trunk zero');
eq(normalizePhone('+91 98765-43210'), '+919876543210', '+91 with separators');
eq(normalizePhone('919876543210'), '+919876543210', '91 prefix without plus');
eq(normalizePhone('0091 9876543210'), '+919876543210', '00 international prefix');
eq(normalizePhone('+1 415 555 0100'), '+14155550100', 'non-Indian with plus');
eq(normalizePhone('12345'), null, 'too short');
eq(normalizePhone('1234567890'), null, 'Indian number must start 6-9');
eq(normalizePhone(''), null, 'empty');
eq(normalizePhone('abc'), null, 'garbage');
eq(phoneTail('+91 98765 43210'), '9876543210', 'tail');

eq(isOptOutReply('STOP'), true, 'STOP');
eq(isOptOutReply('  unsubscribe. '), true, 'unsubscribe');
eq(isOptOutReply('band karo'), true, 'Hinglish opt-out');
eq(isOptOutReply('stop by again soon, food was great'), false, 'sentence containing stop is not opt-out');

const cfg = { start: 21, end: 9, tz: 'Asia/Kolkata' };
// 2026-01-10 16:30 UTC = 22:00 IST (quiet)
const late = new Date('2026-01-10T16:30:00Z');
eq(isQuietTime(late, cfg), true, '22:00 IST is quiet');
eq(isQuietTime(new Date('2026-01-10T06:30:00Z'), cfg), false, '12:00 IST is not quiet');
eq(isQuietTime(new Date('2026-01-10T02:30:00Z'), cfg), true, '08:00 IST is quiet');
const next = nextAllowedSendTime(late, cfg, 0);
eq(next.toISOString(), '2026-01-11T03:30:00.000Z', 'deferred to 09:00 IST next morning');
const noon = new Date('2026-01-10T06:30:00Z');
eq(nextAllowedSendTime(noon, cfg, 0).getTime(), noon.getTime(), 'daytime is unchanged');
eq(isQuietTime(late, null), false, 'quiet hours off');

if (failed) { console.log(`${failed} test(s) failed`); process.exit(1); }
console.log('phone unit tests passed');
