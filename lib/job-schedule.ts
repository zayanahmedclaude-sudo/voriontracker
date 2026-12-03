// Which daily boundaries a background job still has to process. Pure, so it
// can be tested across daylight-saving changes.
//
// A job runs "at HH:MM local time each day" in some zone. The scheduler wakes
// every few minutes and asks for the dates whose boundary instant is in
// (lastRun, now]. Each date is returned once; the caller stores a run marker
// keyed by that date (job_runs), so even overlapping or repeated wake-ups never
// run a date twice. A boundary skipped by a spring-forward jump happens at the
// next valid minute; one repeated in autumn happens once (the first time).

import { addDays, localOf, zonedToUtc } from './shift-resolve';

/** The instant `hhmm` happens on `date` in `zone` (first occurrence; skipped times move forward). */
export function boundaryAt(date: string, hhmm: string, zone: string) {
  return zonedToUtc(date, hhmm, zone);
}

/** Local dates whose boundary falls in (since, until]. Oldest first, at most `max`. */
export function dueDates(since: Date, until: Date, hhmm: string, zone: string, max = 14) {
  if (!(until > since)) return [];
  const first = addDays(localOf(since, zone).date, -1);
  const last = addDays(localOf(until, zone).date, 1);
  const out: string[] = [];
  for (let d = first; d <= last && out.length < max; d = addDays(d, 1)) {
    const at = boundaryAt(d, hhmm, zone);
    if (at > since && at <= until) out.push(d);
  }
  return out;
}

/**
 * The run keys to process now: due dates minus those already marked done.
 * `done` holds keys already in job_runs (e.g. "2026-03-29").
 */
export function pendingRuns(since: Date, until: Date, hhmm: string, zone: string, done: Set<string>) {
  return dueDates(since, until, hhmm, zone).filter((d) => !done.has(d));
}
