// After a flash, once the goggle runs its new firmware, and from the page's
// Sync time button: gives an fpvOS goggle this computer's time zone and country
// (location.js), then its clock. kestrel-gnd takes the zone when SYSTEM > Time
// Zone is NOT SET, so a pilot's own choice stays. The clock is SET_TIME: the
// updater sets the system clock and, where the unit has one (the P1 ground
// units), its battery-backed clock; without one the time holds until the unit
// is switched off.
// Never fails the flash: a goggle that does not take one (an older fpvOS) only
// gets a line in the log, and one back on stock is not asked.
import { CMD } from '../transports/ascent.js';
import { hostLocation, encodeLocation } from '../location.js';

async function ask(session, cmd, payload) {
  const f = await session.request(cmd, payload, { timeoutMs: 5000, retryMs: 1500 });
  const v = new DataView(f.payload.buffer, f.payload.byteOffset, f.payload.byteLength);
  const status = f.payload.length >= 4 ? v.getInt32(0, true) : -1;
  const detail = new TextDecoder().decode(f.payload.subarray(4)).replace(/\0.*$/s, '');
  if (status !== 0) throw new Error(detail || `status ${status}`);
  return detail;
}

// SET_TIME's payload: milliseconds since 1970 UTC, little-endian, 8 bytes.
export function encodeTime(ms) {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(Math.round(ms)), true);
  return out;
}

// The zone, then the clock, each on its own: an older fpvOS that keeps no zone
// may still set the time, and the other way round. Returns what each said, or
// null for one that failed (logged as a warning).
export async function syncClock(session, { where = hostLocation(), now = () => Date.now(), log = () => {} } = {}) {
  const result = { location: null, time: null };
  try {
    await ask(session, CMD.SET_LOCATION, encodeLocation(where));
    result.location = where;
    log(`gave the goggle the time zone ${where.zone || 'a fixed offset'} (${where.tz})${where.country ? `, country ${where.country}` : ''}`);
  } catch (e) {
    log(`the goggle did not take this computer's time zone: ${e.message}`, 'warn');
  }
  try {
    const ms = now();
    result.time = await ask(session, CMD.SET_TIME, encodeTime(ms)) || 'set';
    log(`set the goggle's clock to ${new Date(ms).toISOString()}: ${result.time}`);
  } catch (e) {
    log(`the goggle did not take this computer's time: ${e.message}`, 'warn');
  }
  return result;
}

export async function SEND_LOCATION(ctx) {
  const info = ctx.runtime.finalInfo;
  if (ctx.options.location === false || info?.name !== 'fpvOS updater') return;
  const r = await syncClock(ctx.session, {
    where: ctx.options.location ?? hostLocation(),
    now: ctx.options.now ?? (() => Date.now()),
    log: (m, l) => ctx.report.log(m, l),
  });
  if (r.location) ctx.runtime.location = r.location;
  if (r.time) ctx.runtime.time = r.time;
}
