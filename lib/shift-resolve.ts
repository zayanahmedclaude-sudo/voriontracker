// resolveShift: which shift a person works on a shift date, for any company in
// any time zone. Pure (no database), so it can be unit-tested offline.
//
// Precedence, first match wins:
//   1. a one-day change (shift_assignments)            source 'day'
//   2. a template assigned to the person               source 'person-template'
//   3. the person's weekly schedule (Timeline)         source 'weekly'
//   3b. the hours of a client they follow ("Follow client hours", Clients),
//       in the client's zone, from the date they started following  source 'client'
//   4/5. a template assigned to their team, or to everyone  source 'team-template' / 'workspace-template'
//        (whichever was assigned from the later date; the team wins a tie)
//   6. the workspace default hours in the workspace zone source 'workspace'
//
// The shift date is the date, in the zone the hours are defined in, on which
// the shift STARTS. Times are HH:MM in that zone; startUtc/endUtc are exact
// instants (every timestamp is stored and compared in UTC). A shift whose end
// is at or before its start finishes the next calendar day in that zone.

export const UTC = 'UTC';
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const toMin = (hhmm: string) => {
  const m = HHMM.exec(hhmm || '');
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
};

export function isValidZone(zone: unknown): zone is string {
  if (typeof zone !== 'string' || !zone) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: zone }).format(0); return true; } catch { return false; }
}

export function addDays(date: string, days: number) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

export const dayOfWeek = (date: string) => new Date(`${date}T12:00:00Z`).getUTCDay();

function parts(at: Date, zone: string) {
  const out: Record<string, string> = {};
  for (const p of new Intl.DateTimeFormat('en-CA', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(at)) if (p.type !== 'literal') out[p.type] = p.value;
  return out;
}

/** Offset of `zone` from UTC at an instant, in minutes (e.g. +300 for Karachi). */
export function offsetMinutes(at: Date, zone: string) {
  const p = parts(at, zone);
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return Math.round((asUtc - Math.floor(at.getTime() / 1000) * 1000) / 60000);
}

/** The instant a wall-clock time happens in a zone. Times skipped by a DST jump move forward. */
export function zonedToUtc(date: string, hhmm: string, zone: string) {
  const [y, mo, d] = date.split('-').map(Number);
  const [h, mi] = hhmm.split(':').map(Number);
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const o1 = offsetMinutes(new Date(guess), zone);
  const t1 = guess - o1 * 60_000;
  const t2 = guess - offsetMinutes(new Date(t1), zone) * 60_000;
  const want = `${date}|${h * 60 + mi}`;
  const hits = [...new Set([t1, t2])].filter((t) => { const l = localOf(new Date(t), zone); return `${l.date}|${l.minutes}` === want; });
  // Repeated time (autumn): the first occurrence. Skipped time (spring): the later instant, i.e. moved forward.
  return new Date(hits.length ? Math.min(...hits) : Math.max(t1, t2));
}

/** Local date (YYYY-MM-DD) and minutes since midnight of an instant in a zone. */
export function localOf(at: Date, zone: string) {
  const p = parts(at, zone);
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: +p.hour * 60 + +p.minute };
}

// ------------------------------------------------------------------ inputs

export type TemplateVersion = { effectiveFrom: string; start: string; end: string; workDays: number[] };
export type Template = { id: string; name: string; timeZone: string; versions: TemplateVersion[] };
export type TemplateAssignment = { templateId: string; employeeId?: string | null; departmentId?: string | null; everyone?: boolean; effectiveFrom: string };
export type DayChange = { kind: 'shift' | 'off' | 'leave'; start: string | null; end: string | null; timeZone?: string | null; excused?: boolean; note?: string | null };
export type WeeklyDay = { day: number; start: string; end: string; off?: boolean };
export type WorkspaceZoneEntry = { effectiveFrom: string; timeZone: string; dayStart: string; dayEnd: string };
/** Client working hours from a date, written in the client's zone at that time. */
export type ClientHoursVersion = TemplateVersion & { timeZone: string };
export type ClientHours = { clientId: string; name: string; /** First shift date the person follows them. */ from: string; versions: ClientHoursVersion[] };

export type ShiftContext = {
  /** Workspace zone history, any order. Empty = UTC (workspace not set up). */
  zones: WorkspaceZoneEntry[];
  /** Default hours and work days in the workspace zone, used when nothing else applies. */
  defaultHours: { start: string; end: string; workDays: number[] };
  templates: Map<string, Template>;
  assignments: TemplateAssignment[];
  departmentZones?: Map<string, string | null>;
};

export type PersonContext = {
  id: string;
  departmentId?: string | null;
  /** Confirmed zone (admin). */
  timeZone?: string | null;
  weekly?: WeeklyDay[] | null;
  /** One-day changes keyed by shift date. */
  changes?: Map<string, DayChange>;
  /** The client whose hours the person follows, if any. */
  clientHours?: ClientHours | null;
};

export type ResolvedShift = {
  date: string;
  kind: 'shift' | 'off' | 'leave';
  source: 'day' | 'person-template' | 'weekly' | 'client' | 'team-template' | 'workspace-template' | 'workspace';
  templateId: string | null;
  templateName: string | null;
  /** Zone the hours are written in. */
  timeZone: string;
  start: string | null;
  end: string | null;
  startUtc: Date | null;
  endUtc: Date | null;
  /** Ends on a later calendar day than it starts, in the hours' zone. */
  overnight: boolean;
  /** Where the person sits: confirmed zone, then team zone, then workspace zone. */
  personZone: string;
  excused: boolean;
  note: string | null;
  /** Set when the hours come from a client the person follows (also kept on a day change that replaces them). */
  clientId?: string | null;
  clientName?: string | null;
};

// ------------------------------------------------------------------ helpers

const byFromDesc = <T extends { effectiveFrom: string }>(a: T, b: T) => (a.effectiveFrom < b.effectiveFrom ? 1 : a.effectiveFrom > b.effectiveFrom ? -1 : 0);

/** Workspace zone entry in force on a date (latest effective_from <= date). */
export function workspaceZoneOn(ctx: Pick<ShiftContext, 'zones'>, date: string): WorkspaceZoneEntry {
  const hit = [...ctx.zones].sort(byFromDesc).find((z) => z.effectiveFrom <= date && isValidZone(z.timeZone));
  return hit || { effectiveFrom: '1970-01-01', timeZone: UTC, dayStart: '00:00', dayEnd: '00:00' };
}

export function versionOn(t: Template, date: string) {
  return [...t.versions].sort(byFromDesc).find((v) => v.effectiveFrom <= date) || null;
}

function latest(list: TemplateAssignment[], date: string) {
  return list.filter((a) => a.effectiveFrom <= date).sort(byFromDesc)[0] || null;
}

/** Start/end instants of a shift starting on `date` at `start` in `zone`. */
export function spanOf(date: string, start: string, end: string, zone: string) {
  const s = toMin(start), e = toMin(end);
  const overnight = e <= s;
  return { startUtc: zonedToUtc(date, start, zone), endUtc: zonedToUtc(overnight ? addDays(date, 1) : date, end, zone), overnight };
}

// ------------------------------------------------------------------ resolve

export function resolveShift(ctx: ShiftContext, person: PersonContext, date: string): ResolvedShift {
  const ws = workspaceZoneOn(ctx, date);
  const teamZone = person.departmentId ? ctx.departmentZones?.get(person.departmentId) || null : null;
  const personZone = [person.timeZone, teamZone, ws.timeZone].find(isValidZone) || UTC;

  const make = (
    source: ResolvedShift['source'], kind: ResolvedShift['kind'], zone: string,
    start: string | null, end: string | null, extra: Partial<ResolvedShift> = {},
  ): ResolvedShift => {
    const tz = isValidZone(zone) ? zone : UTC;
    const span = kind === 'shift' && start && end && start !== end ? spanOf(date, start, end, tz) : null;
    return {
      date, kind, source, templateId: null, templateName: null, timeZone: tz,
      start: span ? start : null, end: span ? end : null,
      startUtc: span?.startUtc || null, endUtc: span?.endUtc || null, overnight: !!span?.overnight,
      personZone, excused: false, note: null, ...extra,
    };
  };

  const fromTemplate = (a: TemplateAssignment | null, source: ResolvedShift['source']) => {
    if (!a) return null;
    const t = ctx.templates.get(a.templateId);
    const v = t && versionOn(t, date);
    if (!t || !v) return null;
    const works = v.workDays.includes(dayOfWeek(date));
    return make(source, works ? 'shift' : 'off', t.timeZone, works ? v.start : null, works ? v.end : null, { templateId: t.id, templateName: t.name });
  };

  // 1. One-day change.
  const change = person.changes?.get(date);
  if (change) {
    // A day change without its own zone uses the zone of the shift it replaces.
    const usual = resolveShift(ctx, { ...person, changes: undefined }, date);
    const zone = isValidZone(change.timeZone) ? change.timeZone : usual.timeZone;
    return make('day', change.kind, zone, change.start, change.end, {
      excused: !!change.excused, note: change.note || null,
      templateId: usual.templateId, templateName: usual.templateName,
      clientId: usual.clientId ?? null, clientName: usual.clientName ?? null,
    });
  }

  // 2. Template assigned to the person.
  const mine = fromTemplate(latest(ctx.assignments.filter((a) => a.employeeId === person.id), date), 'person-template');
  if (mine) return mine;

  // 3. Weekly schedule (hours in the person's zone).
  const w = (person.weekly || []).find((d) => d?.day === dayOfWeek(date));
  if (w && (w.off || (HHMM.test(w.start) && HHMM.test(w.end)))) {
    return w.off ? make('weekly', 'off', personZone, null, null) : make('weekly', 'shift', personZone, w.start, w.end);
  }

  // 3b. Hours of the client the person follows, in the client's zone.
  const ch = person.clientHours;
  if (ch && ch.from <= date) {
    const v = [...ch.versions].sort(byFromDesc).find((x) => x.effectiveFrom <= date && isValidZone(x.timeZone));
    if (v) {
      const works = v.workDays.includes(dayOfWeek(date));
      return make('client', works ? 'shift' : 'off', v.timeZone, works ? v.start : null, works ? v.end : null, { clientId: ch.clientId, clientName: ch.name });
    }
  }

  // 4/5. Team or everyone: the later assignment wins, the team wins a tie.
  const teamA = person.departmentId ? latest(ctx.assignments.filter((a) => a.departmentId === person.departmentId), date) : null;
  const allA = latest(ctx.assignments.filter((a) => a.everyone), date);
  const order = teamA && allA && allA.effectiveFrom > teamA.effectiveFrom
    ? [[allA, 'workspace-template'], [teamA, 'team-template']] as const
    : [[teamA, 'team-template'], [allA, 'workspace-template']] as const;
  for (const [a, src] of order) {
    const hit = fromTemplate(a, src);
    if (hit) return hit;
  }

  // 6. Workspace default.
  const works = ctx.defaultHours.workDays.includes(dayOfWeek(date));
  return make('workspace', works ? 'shift' : 'off', ws.timeZone, works ? ctx.defaultHours.start : null, works ? ctx.defaultHours.end : null);
}

/** Shift date an instant belongs to for a template zone/start (before the start = previous day's shift if it is still running). */
export function shiftDateFor(at: Date, zone: string, start: string, end: string) {
  const { date } = localOf(at, zone);
  const today = spanOf(date, start, end, zone);
  if (at >= today.startUtc) return date;
  const prev = spanOf(addDays(date, -1), start, end, zone);
  return at < prev.endUtc ? addDays(date, -1) : date;
}

/** Daylight-saving changes for a zone between two instants (offset before/after). */
export function dstChanges(zone: string, from: Date, days: number) {
  const out: Array<{ at: Date; before: number; after: number }> = [];
  let prev = offsetMinutes(from, zone);
  for (let h = 1; h <= days * 24; h++) {
    const t = new Date(from.getTime() + h * 3_600_000);
    const o = offsetMinutes(t, zone);
    if (o !== prev) {
      // Narrow to the minute.
      let lo = t.getTime() - 3_600_000, hi = t.getTime();
      while (hi - lo > 60_000) { const mid = Math.floor((lo + hi) / 2); if (offsetMinutes(new Date(mid), zone) === prev) lo = mid; else hi = mid; }
      out.push({ at: new Date(hi), before: prev, after: o });
      prev = o;
    }
  }
  return out;
}

/** "GMT+5", "GMT−5", "GMT+5:30". */
export function gmtLabel(minutes: number) {
  const sign = minutes < 0 ? '−' : '+';
  const a = Math.abs(minutes);
  return `GMT${sign}${Math.floor(a / 60)}${a % 60 ? `:${String(a % 60).padStart(2, '0')}` : ''}`;
}
