// Dates and times for display, following the workspace locale (Settings →
// General: date format, 12/24-hour clock, week start) and an explicit zone.
// Every stored timestamp is UTC; these turn it into text for one zone.

export type LocalePrefs = { dateFormat?: string; clock24h?: boolean; weekStart?: 0 | 1 | 6 };
type When = Date | string | number;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const toDate = (v: When) => (v instanceof Date ? v : new Date(v));

function partsIn(at: Date, zone: string) {
  const out: Record<string, string> = {};
  for (const p of new Intl.DateTimeFormat('en-CA', {
    timeZone: zone || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23',
  }).formatToParts(at)) if (p.type !== 'literal') out[p.type] = p.value;
  return out;
}

/** Local calendar date (YYYY-MM-DD) of an instant in a zone. */
export function localDate(at: When, zone: string) {
  const p = partsIn(toDate(at), zone);
  return `${p.year}-${p.month}-${p.day}`;
}

function patternDate(y: number, m: number, d: number, dow: number, prefs: LocalePrefs, weekday: boolean) {
  const f = prefs.dateFormat || 'd MMM yyyy';
  const dd = String(d).padStart(2, '0'), mm = String(m).padStart(2, '0');
  const text =
    f === 'MMM d, yyyy' ? `${MONTHS[m - 1]} ${d}, ${y}`
    : f === 'dd/MM/yyyy' ? `${dd}/${mm}/${y}`
    : f === 'MM/dd/yyyy' ? `${mm}/${dd}/${y}`
    : f === 'yyyy-MM-dd' ? `${y}-${mm}-${dd}`
    : `${d} ${MONTHS[m - 1]} ${y}`;
  return weekday ? `${WEEKDAYS[dow]} ${text}` : text;
}

/** A date-only value ("2026-12-03", a shift date) in the workspace date format. */
export function fmtDay(date: string, prefs: LocalePrefs = {}, opts: { weekday?: boolean; short?: boolean } = {}) {
  const [y, m, d] = date.slice(0, 10).split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  if (opts.short) return `${opts.weekday === false ? '' : `${WEEKDAYS[dow]} `}${d} ${MONTHS[m - 1]}`;
  return patternDate(y, m, d, dow, prefs, !!opts.weekday);
}

/** Calendar date of an instant in a zone, in the workspace date format. */
export function fmtDate(at: When, zone: string, prefs: LocalePrefs = {}, opts: { weekday?: boolean; short?: boolean } = {}) {
  return fmtDay(localDate(at, zone), prefs, opts);
}

/** "7:05 PM" or "19:05" in a zone. */
export function fmtTime(at: When, zone: string, prefs: LocalePrefs = {}) {
  const p = partsIn(toDate(at), zone);
  const h = Number(p.hour) % 24, m = p.minute;
  return prefs.clock24h ? `${String(h).padStart(2, '0')}:${m}` : `${((h + 11) % 12) + 1}:${m} ${h < 12 ? 'AM' : 'PM'}`;
}

/** Date and time in a zone. */
export function fmtDateTime(at: When, zone: string, prefs: LocalePrefs = {}, opts: { short?: boolean } = { short: true }) {
  return `${fmtDate(at, zone, prefs, { short: opts.short, weekday: false })}, ${fmtTime(at, zone, prefs)}`;
}

/** HH:MM wall-clock text ("19:00") in the workspace clock style. */
export function fmtClock(hhmm: string, prefs: LocalePrefs = {}) {
  const [h, m] = hhmm.split(':').map(Number);
  if (!Number.isFinite(h)) return hhmm;
  return prefs.clock24h ? `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}` : `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

/**
 * A span in one zone: "7:00 PM – 3:00 AM +1". The "+1" (or "+2") marks an end
 * on a later local day than the start; `fromDate` (YYYY-MM-DD) marks the start
 * too when it falls after that date, e.g. "1:00 AM +1 – 9:00 AM +1".
 */
export function fmtSpan(start: When, end: When, zone: string, prefs: LocalePrefs = {}, fromDate?: string) {
  const sd = localDate(start, zone), ed = localDate(end, zone);
  const base = fromDate || sd;
  const plus = (d: string) => {
    const n = Math.round((Date.parse(d + 'T00:00:00Z') - Date.parse(base + 'T00:00:00Z')) / 86_400_000);
    return n > 0 ? ` +${n}` : n < 0 ? ` −${-n}` : '';
  };
  return `${fmtTime(start, zone, prefs)}${plus(sd)} – ${fmtTime(end, zone, prefs)}${plus(ed)}`;
}

/** Short zone name at an instant: "PKT", "GMT+5", "EST". */
export function zoneShort(zone: string, at: When = new Date()) {
  try {
    const p = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'short' }).formatToParts(toDate(at));
    return p.find((x) => x.type === 'timeZoneName')?.value || zone;
  } catch { return zone; }
}

/** City part of an IANA zone ("Karachi", "New York"); "UTC" stays. */
export const zoneCity = (zone: string) => (zone === 'UTC' ? 'UTC' : zone.split('/').pop()!.replace(/_/g, ' '));

/** For CSV: an exact ISO timestamp (UTC). Pair it with a time-zone column. */
export const csvTimestamp = (at: When | null | undefined) => (at == null || at === '' ? '' : toDate(at).toISOString());

/** Days of a week starting on the workspace week start, from any date in it. */
export function weekStartOf(date: string, weekStart: 0 | 1 | 6 = 1) {
  const [y, m, d] = date.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  const back = (dow - weekStart + 7) % 7;
  return new Date(Date.UTC(y, m - 1, d - back)).toISOString().slice(0, 10);
}
