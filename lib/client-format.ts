// Display helpers shared by the Clients page, the client portal and the printable invoice.

import { fmtClock, zoneShort, type LocalePrefs } from './format';
import { DAY_SHORT } from './working-hours';

export type ClientHoursView = { timeZone: string; start: string; end: string; workDays: number[] };

export const money = (n: number, currency = 'USD') =>
  `${currency === 'USD' ? '$' : `${currency} `}${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;

export const daysText = (d: number[]) => {
  const s = [...d].sort().join(',');
  if (s === '1,2,3,4,5') return 'Mon–Fri';
  if (s === '0,1,2,3,4') return 'Sun–Thu';
  if (s === '0,1,2,3,4,5,6') return 'Every day';
  return [...d].sort().map((x) => DAY_SHORT[x]).join(', ');
};

export const hoursText = (h: ClientHoursView, prefs: LocalePrefs = {}) =>
  `${fmtClock(h.start, prefs)} – ${fmtClock(h.end, prefs)}${h.end <= h.start ? ' +1' : ''} ${zoneShort(h.timeZone)} · ${daysText(h.workDays)}`;

export const addDaysIso = (d: string, n: number) => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
