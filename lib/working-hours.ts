// Working-hours setup flow helpers (Get started / Settings → General →
// "Working hours"). Pure, shared by the browser and the server, unit-tested.

import { addDays, dayOfWeek, dstChanges, gmtLabel, isValidZone, localOf, offsetMinutes, spanOf, toMin } from './shift-resolve';

export const UTC = 'UTC';

/** Every IANA zone the runtime knows (falls back to a short list). */
export function allZones(): string[] {
  try {
    const list = (Intl as any).supportedValuesOf?.('timeZone') as string[] | undefined;
    if (list?.length) return list.includes(UTC) ? list : [UTC, ...list];
  } catch { /* old runtime */ }
  return [UTC, 'Europe/London', 'Europe/Berlin', 'Asia/Dubai', 'Asia/Karachi', 'Asia/Kolkata', 'Asia/Manila', 'Asia/Singapore', 'Australia/Sydney', 'Pacific/Auckland', 'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles'];
}

export const cityOf = (zone: string) => (zone === UTC ? 'UTC' : zone.split('/').pop()!.replace(/_/g, ' '));

/** "Karachi — GMT+5" / "New York — GMT−5, daylight time in summer". */
export function zoneLabel(zone: string, at = new Date()) {
  const year = at.getUTCFullYear();
  const jan = offsetMinutes(new Date(Date.UTC(year, 0, 15)), zone);
  const jul = offsetMinutes(new Date(Date.UTC(year, 6, 15)), zone);
  const now = offsetMinutes(at, zone);
  const std = Math.min(jan, jul);
  const dst = jan !== jul ? (jan > jul ? 'winter' : 'summer') : null; // southern hemisphere shifts in "winter" months for the north
  const note = dst ? `, daylight time in ${zone.startsWith('Australia/') || zone.startsWith('Pacific/Auckland') || zone.startsWith('America/Santiago') || zone.startsWith('America/Sao_Paulo') ? 'their summer' : 'summer'}` : '';
  return `${cityOf(zone)} — ${gmtLabel(dst ? std : now)}${note}`;
}

export const browserZone = () => {
  try { const z = Intl.DateTimeFormat().resolvedOptions().timeZone; return isValidZone(z) ? z : UTC; } catch { return UTC; }
};

/**
 * Usual work days for a zone's region (0 = Sunday). Editable; only a starting point.
 * Fri–Sat weekend: much of the Gulf and parts of the Middle East and North Africa.
 * Sat–Sun weekend (UAE since 2022) and everywhere else: Mon–Fri.
 */
const FRI_SAT = ['Asia/Riyadh', 'Asia/Kuwait', 'Asia/Qatar', 'Asia/Bahrain', 'Asia/Baghdad', 'Asia/Amman', 'Africa/Cairo', 'Asia/Muscat', 'Africa/Tripoli', 'Africa/Algiers', 'Asia/Aden'];
const THU_FRI = ['Asia/Kabul'];
const FRI_ONLY = ['Asia/Tehran'];
export function regionWorkDays(zone: string): number[] {
  if (FRI_SAT.includes(zone)) return [0, 1, 2, 3, 4];
  if (THU_FRI.includes(zone)) return [6, 0, 1, 2, 3];
  if (FRI_ONLY.includes(zone)) return [6, 0, 1, 2, 3, 4];
  return [1, 2, 3, 4, 5];
}
/** Usual week start for a region (0 Sun, 1 Mon, 6 Sat). */
export function regionWeekStart(zone: string): 0 | 1 | 6 {
  if (FRI_SAT.includes(zone) || FRI_ONLY.includes(zone)) return 6;
  if (zone.startsWith('America/') && !zone.startsWith('America/Sao_Paulo')) return 0;
  return 1;
}

export const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export const DAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** "7:00 PM" / "19:00". */
export function clockText(minutes: number, clock24: boolean) {
  const v = ((minutes % 1440) + 1440) % 1440;
  const h = Math.floor(v / 60), m = v % 60;
  if (clock24) return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

/** Client hours shown in the company's zone on a reference date. */
export function hoursInZone(date: string, start: string, end: string, hoursZone: string, viewZone: string) {
  const span = spanOf(date, start, end, hoursZone);
  const a = localOf(span.startUtc, viewZone), b = localOf(span.endUtc, viewZone);
  return { startMin: a.minutes, endMin: b.minutes, startDate: a.date, endDate: b.date, nextDay: b.date > a.date, startsLaterDay: a.date > date };
}

/**
 * "Your team works 7:00 PM – 3:00 AM (next day) in Karachi. Changes to 6:00 PM in summer."
 * Compares a January and a July weekday so daylight-saving shifts are explained.
 */
export function clientHoursSentence(clientZone: string, start: string, end: string, companyZone: string, clock24 = false, year = new Date().getUTCFullYear()) {
  const pick = (month: number) => {
    // A Wednesday in that month, so weekends never matter.
    let d = `${year}-${String(month).padStart(2, '0')}-14`;
    while (dayOfWeek(d) !== 3) d = addDays(d, 1);
    return hoursInZone(d, start, end, clientZone, companyZone);
  };
  const jan = pick(1), jul = pick(7);
  const city = cityOf(companyZone);
  const first = `${clockText(jan.startMin, clock24)} – ${clockText(jan.endMin, clock24)}${jan.nextDay ? ' (next day)' : ''}`;
  let s = `Your team works ${first} in ${city}.`;
  if (jul.startMin !== jan.startMin) s += ` Changes to ${clockText(jul.startMin, clock24)} in ${clientZoneSeasonWord(clientZone, companyZone)}.`;
  return s;
}
const clientZoneSeasonWord = (a: string, b: string) => (/^(Australia|Pacific\/Auckland)/.test(a) || /^(Australia|Pacific\/Auckland)/.test(b) ? 'July' : 'summer');

/**
 * Report day that covers every shift with some room: starts 4 hours before the
 * earliest start (in the workspace zone), lasts long enough to cover the latest
 * end plus 2 hours, at most 24 hours. Returns HH:MM start/end in `zone`.
 */
export function suggestReportDay(shifts: Array<{ start: string; end: string; zone: string }>, zone: string, refDate: string) {
  if (!shifts.length) return { dayStart: '00:00', dayEnd: '00:00' };
  const spans = shifts.map((s) => spanOf(refDate, s.start, s.end, s.zone));
  const startMin = Math.min(...spans.map((s) => localOf(s.startUtc, zone).minutes));
  const lenMax = Math.max(...spans.map((s) => (s.endUtc.getTime() - s.startUtc.getTime()) / 60000));
  const begin = Math.floor((startMin - 240) / 60) * 60;
  const length = Math.min(1440, Math.ceil((lenMax + 240 + 120) / 60) * 60);
  const pad = (m: number) => { const v = ((m % 1440) + 1440) % 1440; return `${String(Math.floor(v / 60)).padStart(2, '0')}:${String(v % 60).padStart(2, '0')}`; };
  return { dayStart: pad(begin), dayEnd: pad(begin + length) };
}

/** Seven-day preview: each day's block in company time (and the hours' own zone). */
export function weekPreview(fromDate: string, start: string, end: string, hoursZone: string, workDays: number[], companyZone: string) {
  return Array.from({ length: 7 }, (_, i) => {
    const date = addDays(fromDate, i);
    if (!workDays.includes(dayOfWeek(date))) return { date, off: true as const };
    const company = hoursInZone(date, start, end, hoursZone, companyZone);
    return { date, off: false as const, company, own: { startMin: toMin(start), endMin: toMin(end), nextDay: toMin(end) <= toMin(start) } };
  });
}

/** Daylight-saving changes in the next `weeks` weeks, for every zone involved. */
export function upcomingDst(zones: string[], weeks = 8, from = new Date()) {
  const seen = new Set<string>();
  return zones.filter((z) => isValidZone(z) && !seen.has(z) && seen.add(z)).flatMap((z) =>
    dstChanges(z, from, weeks * 7).map((c) => ({ zone: z, at: c.at, before: c.before, after: c.after })));
}
