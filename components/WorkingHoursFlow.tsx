'use client';

// Working hours setup (Get started and Settings → General → "Working hours").
// Five steps: company zone, how people work, work week and locale, preview,
// assign. Nothing is sent until Finish, which posts everything to
// /api/working-hours in one call. Always starts from the current values.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore } from '@/store/auth';
import { useAccess } from '@/lib/useAccess';
import { Icon, useUI } from '@/components/ui';
import { fmtDay, type LocalePrefs } from '@/lib/format';
import {
  DAY_NAMES, DAY_SHORT, allZones, browserZone, cityOf, clientHoursSentence, clockText,
  regionWeekStart, regionWorkDays, suggestReportDay, upcomingDst, weekPreview, zoneLabel,
} from '@/lib/working-hours';
import { addDays, isValidZone, localOf, toMin } from '@/lib/shift-resolve';

// ------------------------------------------------------------------ types

type Version = { effectiveFrom: string; start: string; end: string; workDays: number[] };
type ApiTemplate = { id: string; name: string; time_zone: string; kind: string; archived: boolean; versions: Version[]; assignments: Array<{ everyone: boolean; department_id: string | null; employee_id: string | null }> };
type Dept = { id: string; name: string; time_zone: string | null; people: number };
export type WorkingHoursData = {
  migrated: boolean; canEdit: boolean; today?: string;
  settings?: {
    timezone: string; dayStart: string; dayEnd: string; workDays: number[]; weekStart: 0 | 1 | 6;
    clock24h: boolean; dateFormat: string; workingHoursSetAt: string | null;
    zoneHistory?: Array<{ effectiveFrom: string; timeZone: string; dayStart: string; dayEnd: string }>;
  };
  templates?: ApiTemplate[];
  departments?: Dept[];
};

type Mode = 'office' | 'client' | 'mixed';
type Row = { key: string; name: string; zone: string; start: string; end: string; workDays: number[]; kind: 'office' | 'client' | 'custom' };

const STEPS = ['Where is your company?', 'How do your people work?', 'Work week', 'Preview', 'Who works when'];
const DATE_FORMATS = ['d MMM yyyy', 'MMM d, yyyy', 'dd/MM/yyyy', 'MM/dd/yyyy', 'yyyy-MM-dd'];
const WEEK_STARTS: Array<0 | 1 | 6> = [6, 0, 1];
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

// ------------------------------------------------------------------ helpers

let ZONE_OPTIONS: Array<[string, string]> | null = null;
/** Every zone with its label, computed once per page load (it is a few hundred Intl calls). */
function zoneOptions() {
  if (!ZONE_OPTIONS) ZONE_OPTIONS = allZones().map((z) => [z, zoneLabel(z)] as [string, string]);
  return ZONE_OPTIONS;
}

const daysBetween = (a: string, b: string) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86_400_000);
const latest = (t: ApiTemplate) => t.versions[t.versions.length - 1] || null;
const daysText = (days: number[]) => {
  const set = WEEK_ORDER.filter((d) => days.includes(d));
  if (!set.length) return 'No days';
  if (set.length === 7) return 'Every day';
  return set.map((d) => DAY_SHORT[d]).join(', ');
};
const durText = (min: number) => (Math.abs(min) % 60 === 0 ? `${Math.abs(min) / 60} hour${Math.abs(min) === 60 ? '' : 's'}` : `${Math.abs(min)} minutes`);

/** "Reports count each day from 3:00 PM to 7:00 AM next day, Karachi time." */
export function reportDayText(dayStart: string, dayEnd: string, zone: string, clock24: boolean) {
  const s = toMin(dayStart), e = toMin(dayEnd);
  if (!Number.isFinite(s) || !Number.isFinite(e)) return '';
  return `Reports count each day from ${clockText(s, clock24)} to ${clockText(e, clock24)}${e <= s ? ' next day' : ''}, ${cityOf(zone)} time.`;
}

function initialRows(data: WorkingHoursData, zone: string): { mode: Mode; rows: Row[] } {
  const active = (data.templates || []).filter((t) => !t.archived && latest(t));
  const rows: Row[] = active.map((t, i) => {
    const v = latest(t)!;
    return { key: `t${i}`, name: t.name, zone: t.time_zone, start: v.start.slice(0, 5), end: v.end.slice(0, 5), workDays: v.workDays, kind: (['office', 'client', 'custom'].includes(t.kind) ? t.kind : 'custom') as Row['kind'] };
  });
  if (rows.length === 1 && rows[0].kind === 'client') return { mode: 'client', rows };
  if (rows.length === 1) return { mode: 'office', rows };
  if (rows.length > 1) return { mode: 'mixed', rows };
  return { mode: 'office', rows: [] };
}

// ------------------------------------------------------------------ small pieces

function ZoneSelect({ id, value, onChange, label, empty }: { id: string; value: string; onChange: (v: string) => void; label: string; empty?: string }) {
  const opts = zoneOptions();
  const has = !value || opts.some(([z]) => z === value);
  return (
    <div className="fld">
      <label htmlFor={id}>{label}</label>
      <select id={id} className="in" value={value} onChange={(e) => onChange(e.target.value)}>
        {empty !== undefined && <option value="">{empty}</option>}
        {!has && <option value={value}>{zoneLabel(value)}</option>}
        {opts.map(([z, l]) => <option key={z} value={z}>{l}</option>)}
      </select>
    </div>
  );
}

function DayToggles({ value, onChange, label }: { value: number[]; onChange: (v: number[]) => void; label: string }) {
  return (
    <div role="group" aria-label={label} className="row" style={{ gap: 4 }}>
      {WEEK_ORDER.map((d) => {
        const on = value.includes(d);
        return (
          <button key={d} type="button" className={`chip ${on ? 'on' : ''}`} aria-pressed={on} aria-label={DAY_NAMES[d]} style={{ height: 30, padding: '0 9px' }}
            onClick={() => onChange(on ? value.filter((x) => x !== d) : [...value, d].sort())}>
            {DAY_SHORT[d]}
          </button>
        );
      })}
    </div>
  );
}

function TimePair({ idBase, start, end, onChange, zone }: { idBase: string; start: string; end: string; onChange: (s: string, e: string) => void; zone: string }) {
  return (
    <div className="row" style={{ gap: 10, alignItems: 'flex-end' }}>
      <div className="fld"><label htmlFor={`${idBase}-s`}>Starts ({cityOf(zone)} time)</label>
        <input id={`${idBase}-s`} type="time" className="in mono" value={start} onChange={(e) => onChange(e.target.value, end)} /></div>
      <div className="fld"><label htmlFor={`${idBase}-e`}>Ends</label>
        <input id={`${idBase}-e`} type="time" className="in mono" value={end} onChange={(e) => onChange(start, e.target.value)} /></div>
      {HHMM.test(start) && HHMM.test(end) && toMin(end) <= toMin(start) && <span className="pill b" style={{ marginBottom: 8 }}>Ends next day</span>}
    </div>
  );
}

function Choice({ on, onClick, title, desc, children }: { on: boolean; onClick: () => void; title: string; desc: string; children?: ReactNode }) {
  return (
    <div className="card pad" style={{ borderColor: on ? 'var(--lime)' : undefined, display: 'flex', flexDirection: 'column', gap: 12 }}>
      <button type="button" aria-pressed={on} onClick={onClick}
        style={{ background: 'none', border: 0, padding: 0, color: 'inherit', font: 'inherit', textAlign: 'left', cursor: 'pointer', display: 'flex', gap: 10, alignItems: 'flex-start' }}>
        <span style={{ width: 18, height: 18, borderRadius: '50%', flex: 'none', marginTop: 2, border: on ? '5px solid var(--lime)' : '1.5px solid var(--line2)' }} aria-hidden="true" />
        <span><b style={{ fontWeight: 600 }}>{title}</b><span className="note" style={{ display: 'block', marginTop: 2 }}>{desc}</span></span>
      </button>
      {on && children}
    </div>
  );
}

type Block = { left: number; len: number; title: string; plus: number };

/** Seven-day strip; one bar per shift, overnight shifts cross the day line as one bar. */
function Strip({ label, dates, blocks, prefs }: { label: string; dates: string[]; blocks: Block[]; prefs: LocalePrefs }) {
  const total = 7 * 1440;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <div className="sub" style={{ fontSize: 12.5 }}>{label}</div>
      <div role="img" aria-label={`${label}: ${blocks.map((b) => b.title).join('; ') || 'no shifts'}`}
        style={{ position: 'relative', height: 30, borderRadius: 8, background: 'var(--s2)', border: '1px solid var(--line)', overflow: 'hidden' }}>
        {dates.map((d, i) => i > 0 && <span key={d} aria-hidden="true" style={{ position: 'absolute', top: 0, bottom: 0, left: `${(i / 7) * 100}%`, borderLeft: '1px solid var(--line2)' }} />)}
        {blocks.map((b, i) => {
          const left = Math.max(0, b.left), right = Math.min(total, b.left + b.len);
          if (right <= left) return null;
          return (
            <span key={i} title={b.title} aria-hidden="true"
              style={{ position: 'absolute', top: 5, bottom: 5, left: `${(left / total) * 100}%`, width: `${((right - left) / total) * 100}%`, background: 'var(--lime)', borderRadius: 5, color: '#0C0F14', fontSize: 10, fontWeight: 600, display: 'flex', alignItems: 'center', justifyContent: 'flex-end', paddingRight: 3, overflow: 'hidden' }}>
              {b.plus > 0 ? `+${b.plus}` : ''}
            </span>
          );
        })}
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7,1fr)' }} aria-hidden="true">
        {dates.map((d) => <span key={d} className="note" style={{ textAlign: 'center' }}>{fmtDay(d, prefs, { short: true })}</span>)}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ read-only summary

export function WorkingHoursSummary({ data, prefs }: { data: WorkingHoursData; prefs: LocalePrefs }) {
  const s = data.settings!;
  const active = (data.templates || []).filter((t) => !t.archived);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div><b style={{ fontWeight: 500 }}>Company time zone</b><div className="sub">{zoneLabel(s.timezone)}</div></div>
      <div><b style={{ fontWeight: 500 }}>Report day</b><div className="sub">{reportDayText(s.dayStart, s.dayEnd, s.timezone, !!prefs.clock24h)}</div></div>
      <div><b style={{ fontWeight: 500 }}>Work days</b><div className="sub">{daysText(s.workDays)}</div></div>
      <div><b style={{ fontWeight: 500 }}>Shifts</b>
        {active.length ? (
          <ul style={{ margin: '4px 0 0', paddingLeft: 18 }} className="sub">
            {active.map((t) => {
              const v = latest(t);
              return <li key={t.id}>{t.name}: {v ? `${clockText(toMin(v.start.slice(0, 5)), !!prefs.clock24h)} – ${clockText(toMin(v.end.slice(0, 5)), !!prefs.clock24h)}${toMin(v.end.slice(0, 5)) <= toMin(v.start.slice(0, 5)) ? ' +1' : ''}, ${cityOf(t.time_zone)} time, ${daysText(v.workDays)}` : 'no hours yet'}</li>;
            })}
          </ul>
        ) : <div className="sub">No shifts set up yet.</div>}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ the flow

export default function WorkingHoursFlow({ onClose, onDone }: { onClose: () => void; onDone?: () => void }) {
  const { token } = useAuthStore();
  const { refresh } = useAccess();
  const { modal, toast } = useUI();
  const [data, setData] = useState<WorkingHoursData | null>(null);
  const [error, setError] = useState('');
  const [step, setStep] = useState(0);
  const [busy, setBusy] = useState(false);
  const headRef = useRef<HTMLHeadingElement>(null);

  // Flow state (filled from the current values once loaded).
  const [zone, setZone] = useState('');
  const [query, setQuery] = useState('');
  const [mode, setMode] = useState<Mode>('office');
  const [office, setOffice] = useState({ start: '09:00', end: '17:00' });
  const [client, setClient] = useState({ zone: 'America/New_York', start: '09:00', end: '17:00', workDays: [1, 2, 3, 4, 5] });
  const [rows, setRows] = useState<Row[]>([]);
  const [workDays, setWorkDays] = useState<number[]>([1, 2, 3, 4, 5]);
  const [daysTouched, setDaysTouched] = useState(false);
  const [weekStart, setWeekStart] = useState<0 | 1 | 6>(1);
  const [clock24h, setClock24h] = useState(false);
  const [dateFormat, setDateFormat] = useState('d MMM yyyy');
  const [assignMode, setAssignMode] = useState<'everyone' | 'teams'>('everyone');
  const [everyoneKey, setEveryoneKey] = useState('');
  const [teamKeys, setTeamKeys] = useState<Record<string, string>>({});
  const [teamZones, setTeamZones] = useState<Record<string, string>>({});
  const [effectiveFrom, setEffectiveFrom] = useState('');

  const load = useCallback(async () => {
    if (!token) return;
    try {
      const d = await apiFetch<WorkingHoursData>('/api/working-hours', { token, expect: 'json' });
      setData(d);
      setError('');
      if (!d.migrated || !d.settings) return;
      const s = d.settings;
      const setUp = !!s.workingHoursSetAt;
      const z = setUp && isValidZone(s.timezone) ? s.timezone : browserZone();
      setZone(z);
      setWorkDays(setUp && s.workDays?.length ? s.workDays : regionWorkDays(z));
      setDaysTouched(setUp);
      setWeekStart(setUp ? s.weekStart : regionWeekStart(z));
      setClock24h(!!s.clock24h);
      setDateFormat(DATE_FORMATS.includes(s.dateFormat) ? s.dateFormat : 'd MMM yyyy');
      const init = initialRows(d, z);
      setMode(init.mode);
      if (init.mode === 'office' && init.rows[0]) setOffice({ start: init.rows[0].start, end: init.rows[0].end });
      if (init.mode === 'client') setClient({ zone: init.rows[0].zone, start: init.rows[0].start, end: init.rows[0].end, workDays: init.rows[0].workDays });
      setRows(init.mode === 'mixed' ? init.rows : [{ key: 't0', name: 'Day shift', zone: z, start: '09:00', end: '17:00', workDays: regionWorkDays(z), kind: 'custom' }]);
      if (!init.rows.length && z.startsWith('America/')) setClient((c) => ({ ...c, zone: 'Europe/London' }));
      // Assignment: everyone, or per team when templates were assigned to teams.
      const teamAssigned = (d.templates || []).some((t) => !t.archived && t.assignments.some((a) => a.department_id));
      setAssignMode(teamAssigned ? 'teams' : 'everyone');
      setTeamZones(Object.fromEntries((d.departments || []).map((x) => [x.id, x.time_zone || ''])));
      setEffectiveFrom(addDays(d.today || new Date().toISOString().slice(0, 10), 1));
    } catch (e: any) { setError(e?.message || 'Couldn’t load working hours'); }
  }, [token]);
  useEffect(() => { void load(); }, [load]);

  useEffect(() => { headRef.current?.focus(); }, [step]);

  const prefs: LocalePrefs = { clock24h, dateFormat, weekStart };
  const today = data?.today || new Date().toISOString().slice(0, 10);
  const setUp = !!data?.settings?.workingHoursSetAt;

  /** The shifts that Finish will create. */
  const templates: Row[] = useMemo(() => {
    if (mode === 'office') return [{ key: 'office', name: 'Office hours', zone, start: office.start, end: office.end, workDays, kind: 'office' }];
    if (mode === 'client') return [{ key: 'client', name: `${cityOf(client.zone)} client hours`, zone: client.zone, start: client.start, end: client.end, workDays: client.workDays, kind: 'client' }];
    return rows.map((r) => ({ ...r, kind: r.kind === 'client' || r.kind === 'office' ? r.kind : 'custom' }));
  }, [mode, zone, office, client, rows, workDays]);

  const validTemplates = templates.every((t) => t.name.trim() && isValidZone(t.zone) && HHMM.test(t.start) && HHMM.test(t.end) && t.start !== t.end && t.workDays.length);
  const report = useMemo(() => (validTemplates && isValidZone(zone) && effectiveFrom
    ? suggestReportDay(templates.map((t) => ({ start: t.start, end: t.end, zone: t.zone })), zone, effectiveFrom)
    : null), [validTemplates, templates, zone, effectiveFrom]);

  // Keep the assignment selects pointing at shifts that exist.
  const keys = templates.map((t) => t.key).join('|');
  useEffect(() => {
    const list = keys.split('|').filter(Boolean);
    setEveryoneKey((k) => (list.includes(k) ? k : list[0] || ''));
    setTeamKeys((cur) => {
      const next: Record<string, string> = {};
      for (const dep of data?.departments || []) next[dep.id] = list.includes(cur[dep.id]) ? cur[dep.id] : list[0] || '';
      return next;
    });
  }, [keys, data?.departments]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase().replace(/\s+/g, ' ');
    const all = zoneOptions();
    if (!q) return all;
    return all.filter(([z, l]) => z.toLowerCase().replace(/_/g, ' ').includes(q) || l.toLowerCase().includes(q));
  }, [query]);

  // ---------------------------------------------------------------- validation

  const problem = (): string | null => {
    if (step === 0 && !isValidZone(zone)) return 'Pick your company’s time zone';
    if (step === 1) {
      if (mode === 'mixed' && !rows.length) return 'Add at least one shift';
      for (const t of templates) {
        if (!t.name.trim()) return 'Name every shift';
        if (!isValidZone(t.zone)) return `Pick a time zone for ${t.name}`;
        if (!HHMM.test(t.start) || !HHMM.test(t.end)) return `Use times like 09:00 and 17:00 for ${t.name}`;
        if (t.start === t.end) return `Start and end can’t be the same for ${t.name}`;
        if (!t.workDays.length) return `Pick work days for ${t.name}`;
      }
    }
    if (step === 2 && !workDays.length) return 'Pick at least one work day';
    if (step === 4) {
      if (!effectiveFrom || effectiveFrom < today) return 'Pick a start date from today on';
      if (assignMode === 'everyone' && !everyoneKey) return 'Pick the shift for everyone';
      if (assignMode === 'teams' && !Object.values(teamKeys).some(Boolean)) return 'Pick a shift for at least one team';
    }
    return null;
  };

  const next = () => {
    const p = problem();
    if (p) { toast(p, 'warn'); return; }
    if (step === 0 && !daysTouched) {
      // Work week follows the region until the admin changes it.
      setWorkDays(regionWorkDays(zone));
      setWeekStart(regionWeekStart(zone));
    }
    setStep((s) => Math.min(STEPS.length - 1, s + 1));
  };

  // ---------------------------------------------------------------- finish

  const finish = async (): Promise<boolean> => {
    if (!token || !data?.settings || !report) return false;
    setBusy(true);
    try {
      await apiFetch('/api/working-hours', {
        token, method: 'POST', expect: 'json',
        body: JSON.stringify({
          action: 'finish', timezone: zone, workDays, weekStart, effectiveFrom,
          dayStart: report.dayStart, dayEnd: report.dayEnd,
          templates: templates.map((t) => ({ key: t.key, name: t.name.trim(), timeZone: t.zone, kind: t.kind, start: t.start, end: t.end, workDays: t.workDays })),
          assign: assignMode === 'everyone' ? { everyone: everyoneKey } : { teams: Object.fromEntries(Object.entries(teamKeys).filter(([, k]) => k)) },
        }),
      });
      const s = data.settings;
      const warnings: string[] = [];
      if (clock24h !== s.clock24h || dateFormat !== s.dateFormat || weekStart !== s.weekStart) {
        await apiFetch('/api/settings', { token, method: 'PUT', expect: 'json', body: JSON.stringify({ weekStart, clock24h, dateFormat }) })
          .catch(() => warnings.push('clock and date format'));
      }
      for (const dep of data.departments || []) {
        const want = teamZones[dep.id] || '';
        if (assignMode === 'teams' && want !== (dep.time_zone || '')) {
          await apiFetch('/api/working-hours', { token, method: 'PUT', expect: 'json', body: JSON.stringify({ action: 'team-zone', departmentId: dep.id, timeZone: want || null }) })
            .catch(() => warnings.push(`${dep.name} time zone`));
        }
      }
      toast(warnings.length ? `Working hours saved. Couldn’t save: ${warnings.join(', ')}` : 'Working hours saved', warnings.length ? 'warn' : undefined);
      await refresh();
      onDone?.();
      onClose();
      return true;
    } catch (e: any) {
      toast(e?.message || 'Couldn’t save working hours', 'warn');
      return false;
    } finally { setBusy(false); }
  };

  const confirmFinish = async () => {
    const p = problem();
    if (p) { toast(p, 'warn'); return; }
    if (!token || !data?.settings || !report) return;
    const s = data.settings;
    const changed = zone !== s.timezone || report.dayStart !== s.dayStart?.slice(0, 5) || report.dayEnd !== s.dayEnd?.slice(0, 5);
    if (!setUp || !changed) { await finish(); return; }
    setBusy(true);
    try {
      const imp = await apiFetch<{ message: string }>('/api/working-hours', {
        token, method: 'POST', expect: 'json',
        body: JSON.stringify({ action: 'impact', timezone: zone, dayStart: report.dayStart, dayEnd: report.dayEnd, effectiveFrom }),
      });
      setBusy(false);
      modal({
        title: 'Change working hours?',
        body: <p className="sub" style={{ margin: 0 }}>{imp.message}</p>,
        ok: 'Apply changes',
        onOk: async () => ((await finish()) ? undefined : false),
      });
    } catch (e: any) {
      setBusy(false);
      toast(e?.message || 'Couldn’t check what changes', 'warn');
    }
  };

  // ---------------------------------------------------------------- render

  const frame = (body: ReactNode, foot?: ReactNode) => (
    <section className="card" aria-label="Working hours">
      <div className="hd">
        <h2>Working hours</h2>
        <button type="button" className="btn sm gh" onClick={onClose}><Icon name="x" size={14} />Close</button>
      </div>
      <div className="pad" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>{body}</div>
      {foot && <div className="hd" style={{ borderTop: '1px solid var(--line-soft)', borderBottom: 0, justifyContent: 'flex-end' }}>{foot}</div>}
    </section>
  );

  if (error) return frame(<div className="empty" style={{ color: 'var(--danger)' }}>{error}</div>);
  if (!data) return frame(<div className="empty">Loading working hours…</div>);
  if (!data.migrated || !data.settings) return frame(<div className="sub">Working hours need the database update in <span className="mono">migrations/20261206_shift_timezones.sql</span>.</div>);
  if (!data.canEdit) return frame(<><div className="note">Only Super Admins and Admins can change working hours.</div><WorkingHoursSummary data={data} prefs={prefs} /></>);

  const dates = Array.from({ length: 7 }, (_, i) => addDays(effectiveFrom || today, i));

  const stepBody = () => {
    // ---- 1. company zone
    if (step === 0) return (
      <>
        <p className="sub" style={{ margin: 0 }}>Reports, schedules and screenshots use this zone unless a shift says otherwise.{!setUp && ' We picked it from this browser; check it’s right.'}</p>
        <div className="fld">
          <label htmlFor="wh-q">Search by city or zone</label>
          <input id="wh-q" className="in" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="e.g. Karachi, London, New York" autoComplete="off" />
        </div>
        <div className="fld">
          <label htmlFor="wh-zone">Company time zone ({filtered.length} match{filtered.length === 1 ? '' : 'es'})</label>
          <select id="wh-zone" className="in" size={8} style={{ height: 'auto', padding: 6 }} value={zone} onChange={(e) => setZone(e.target.value)}>
            {filtered.map(([z, l]) => <option key={z} value={z}>{l}</option>)}
          </select>
        </div>
        {isValidZone(zone) && <div className="row" style={{ gap: 8 }}><Icon name="globe" size={15} /><b style={{ fontWeight: 500 }}>{zoneLabel(zone)}</b><span className="note">{zone}</span></div>}
      </>
    );

    // ---- 2. how people work
    if (step === 1) return (
      <>
        <Choice on={mode === 'office'} onClick={() => setMode('office')} title="Same hours as our office" desc={`A day shift in ${cityOf(zone)} time.`}>
          <TimePair idBase="wh-o" start={office.start} end={office.end} zone={zone} onChange={(start, end) => setOffice({ start, end })} />
        </Choice>
        <Choice on={mode === 'client'} onClick={() => setMode('client')} title="Serving clients in another time zone" desc="Your team works the client’s hours.">
          <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%,260px),1fr))' }}>
            <ZoneSelect id="wh-cz" label="Client time zone" value={client.zone} onChange={(v) => setClient((c) => ({ ...c, zone: v }))} />
          </div>
          <TimePair idBase="wh-c" start={client.start} end={client.end} zone={client.zone} onChange={(start, end) => setClient((c) => ({ ...c, start, end }))} />
          <div className="fld"><span style={{ fontSize: 12.5, color: 'var(--ink2)', fontWeight: 500 }}>Client work days</span>
            <DayToggles label="Client work days" value={client.workDays} onChange={(v) => setClient((c) => ({ ...c, workDays: v }))} /></div>
          {isValidZone(client.zone) && HHMM.test(client.start) && HHMM.test(client.end) && client.start !== client.end && (
            <div className="sub" style={{ color: 'var(--ink)' }}>{clientHoursSentence(client.zone, client.start, client.end, zone, clock24h)}</div>
          )}
        </Choice>
        <Choice on={mode === 'mixed'} onClick={() => setMode('mixed')} title="Mixed or several shifts" desc="Add each shift. You can add more later.">
          <div className="list" style={{ border: '1px solid var(--line)', borderRadius: 10 }}>
            {rows.map((r, i) => {
              const upd = (patch: Partial<Row>) => setRows((list) => list.map((x) => (x.key === r.key ? { ...x, ...patch } : x)));
              return (
                <div key={r.key} className="li" style={{ alignItems: 'flex-end' }}>
                  <div className="fld" style={{ flex: '1 1 160px' }}><label htmlFor={`wh-n${i}`}>Shift name</label>
                    <input id={`wh-n${i}`} className="in" value={r.name} maxLength={80} onChange={(e) => upd({ name: e.target.value })} /></div>
                  <div style={{ flex: '1 1 220px' }}><ZoneSelect id={`wh-z${i}`} label="Time zone" value={r.zone} onChange={(v) => upd({ zone: v })} /></div>
                  <TimePair idBase={`wh-m${i}`} start={r.start} end={r.end} zone={r.zone} onChange={(start, end) => upd({ start, end })} />
                  <div className="fld"><span style={{ fontSize: 12.5, color: 'var(--ink2)', fontWeight: 500 }}>Work days</span>
                    <DayToggles label={`Work days for ${r.name || `shift ${i + 1}`}`} value={r.workDays} onChange={(v) => upd({ workDays: v })} /></div>
                  <button type="button" className="btn sm gh" disabled={rows.length < 2} onClick={() => setRows((list) => list.filter((x) => x.key !== r.key))}>
                    <Icon name="trash" size={13} />Remove
                  </button>
                </div>
              );
            })}
          </div>
          <div><button type="button" className="btn sm" onClick={() => setRows((list) => [...list, { key: `n${Date.now()}`, name: `Shift ${list.length + 1}`, zone, start: '09:00', end: '17:00', workDays, kind: 'custom' }])}>
            <Icon name="plus" size={13} />Add a shift</button></div>
        </Choice>
      </>
    );

    // ---- 3. work week and locale
    if (step === 2) return (
      <>
        <div className="fld"><span style={{ fontSize: 12.5, color: 'var(--ink2)', fontWeight: 500 }}>Company work days</span>
          <DayToggles label="Company work days" value={workDays} onChange={(v) => { setWorkDays(v); setDaysTouched(true); }} />
          <span className="note">Weekend: {daysText([0, 1, 2, 3, 4, 5, 6].filter((d) => !workDays.includes(d))) === 'No days' ? 'none' : daysText([0, 1, 2, 3, 4, 5, 6].filter((d) => !workDays.includes(d)))}.{mode !== 'office' && ' Each shift keeps its own work days from the last step.'}</span>
        </div>
        <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%,200px),1fr))' }}>
          <div className="fld"><label htmlFor="wh-ws">Week starts on</label>
            <select id="wh-ws" className="in" value={weekStart} onChange={(e) => { setWeekStart(Number(e.target.value) as 0 | 1 | 6); setDaysTouched(true); }}>
              {WEEK_STARTS.map((d) => <option key={d} value={d}>{DAY_NAMES[d]}</option>)}
            </select></div>
          <div className="fld"><label htmlFor="wh-clk">Clock</label>
            <select id="wh-clk" className="in" value={clock24h ? '24' : '12'} onChange={(e) => setClock24h(e.target.value === '24')}>
              <option value="12">12-hour ({clockText(19 * 60, false)})</option>
              <option value="24">24-hour ({clockText(19 * 60, true)})</option>
            </select></div>
          <div className="fld"><label htmlFor="wh-df">Date format</label>
            <select id="wh-df" className="in" value={dateFormat} onChange={(e) => setDateFormat(e.target.value)}>
              {DATE_FORMATS.map((f) => <option key={f} value={f}>{fmtDay(today, { dateFormat: f })}</option>)}
            </select></div>
        </div>
      </>
    );

    // ---- 4. preview
    if (step === 3) {
      const dst = upcomingDst([zone, ...templates.map((t) => t.zone)]);
      const otherZones = templates.some((t) => t.zone !== zone);
      return (
        <>
          <p className="sub" style={{ margin: 0 }}>The first week from {fmtDay(dates[0], prefs, { weekday: true })}. Night shifts show as one bar across midnight, marked +1.</p>
          {templates.map((t) => {
            const wp = weekPreview(dates[0], t.start, t.end, t.zone, t.workDays, zone);
            const company: Block[] = [], own: Block[] = [];
            for (const [i, d] of wp.entries()) {
              if (d.off) continue;
              const c = d.company;
              const left = daysBetween(dates[0], c.startDate) * 1440 + c.startMin;
              const end = daysBetween(dates[0], c.endDate) * 1440 + c.endMin;
              const plus = daysBetween(c.startDate, c.endDate);
              company.push({ left, len: end - left, plus, title: `${fmtDay(c.startDate, prefs, { short: true })}: ${clockText(c.startMin, clock24h)} – ${clockText(c.endMin, clock24h)}${plus ? ` +${plus}` : ''}` });
              const oEnd = d.own.endMin + (d.own.nextDay ? 1440 : 0);
              own.push({ left: i * 1440 + d.own.startMin, len: oEnd - d.own.startMin, plus: d.own.nextDay ? 1 : 0, title: `${fmtDay(d.date, prefs, { short: true })}: ${clockText(d.own.startMin, clock24h)} – ${clockText(d.own.endMin, clock24h)}${d.own.nextDay ? ' +1' : ''}` });
            }
            const first = company[0];
            return (
              <div key={t.key} className="card pad" style={{ display: 'flex', flexDirection: 'column', gap: 10, background: 'transparent' }}>
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <b style={{ fontWeight: 600 }}>{t.name}</b>
                  <span className="note">{daysText(t.workDays)}{first ? ` · ${first.title.split(': ')[1]} ${cityOf(zone)} time` : ''}</span>
                </div>
                <Strip label={`Company time (${cityOf(zone)})`} dates={dates} blocks={company} prefs={prefs} />
                {t.zone !== zone && <Strip label={`${t.kind === 'client' ? 'Client' : 'Shift'} time (${cityOf(t.zone)})`} dates={dates} blocks={own} prefs={prefs} />}
              </div>
            );
          })}
          {report && <div className="row" style={{ gap: 8, flexWrap: 'nowrap' }}><Icon name="file" size={15} /><span className="sub">{reportDayText(report.dayStart, report.dayEnd, zone, clock24h)}</span></div>}
          {dst.length > 0 ? dst.map((c, i) => {
            const fwd = c.after > c.before;
            const shift = durText(c.after - c.before);
            const city = cityOf(c.zone);
            const extra = c.zone === zone
              ? (otherZones ? ` Shifts set in other time zones will show ${shift} ${fwd ? 'later' : 'earlier'} in ${city} time.` : '')
              : ` Shifts set in ${city} time will show ${shift} ${fwd ? 'earlier' : 'later'} in ${cityOf(zone)} time.`;
            return (
              <div key={i} className="row" style={{ gap: 8, flexWrap: 'nowrap' }}>
                <Icon name="alert" size={15} color="var(--amber)" />
                <span className="sub">Clocks in {city} go {fwd ? 'forward' : 'back'} {shift} on {fmtDay(localOf(c.at, c.zone).date, prefs, { weekday: true })}.{extra}</span>
              </div>
            );
          }) : <div className="note">No daylight-saving changes in the next 8 weeks.</div>}
        </>
      );
    }

    // ---- 5. assign
    const depts = data.departments || [];
    return (
      <>
        <div className="seg" role="group" aria-label="Apply shifts to" style={{ alignSelf: 'flex-start' }}>
          <button type="button" className={assignMode === 'everyone' ? 'on' : ''} aria-pressed={assignMode === 'everyone'} onClick={() => setAssignMode('everyone')}>Apply to everyone</button>
          <button type="button" className={assignMode === 'teams' ? 'on' : ''} aria-pressed={assignMode === 'teams'} disabled={!depts.length} onClick={() => setAssignMode('teams')}>Choose per team</button>
        </div>
        {assignMode === 'everyone' ? (
          <div className="fld" style={{ maxWidth: 360 }}><label htmlFor="wh-all">Shift for everyone</label>
            <select id="wh-all" className="in" value={everyoneKey} onChange={(e) => setEveryoneKey(e.target.value)}>
              {templates.map((t) => <option key={t.key} value={t.key}>{t.name}</option>)}
            </select></div>
        ) : (
          <div className="list" style={{ border: '1px solid var(--line)', borderRadius: 10 }}>
            {depts.map((d) => (
              <div key={d.id} className="li" style={{ alignItems: 'flex-end' }}>
                <div style={{ flex: '1 1 160px' }}><b style={{ fontWeight: 500 }}>{d.name}</b><div className="note">{d.people} {d.people === 1 ? 'person' : 'people'}</div></div>
                <div className="fld" style={{ flex: '1 1 180px' }}><label htmlFor={`wh-t${d.id}`}>Shift</label>
                  <select id={`wh-t${d.id}`} className="in" value={teamKeys[d.id] || ''} onChange={(e) => setTeamKeys((m) => ({ ...m, [d.id]: e.target.value }))}>
                    <option value="">Not assigned</option>
                    {templates.map((t) => <option key={t.key} value={t.key}>{t.name}</option>)}
                  </select></div>
                <div style={{ flex: '1 1 220px' }}>
                  <ZoneSelect id={`wh-tz${d.id}`} label="Team time zone (optional)" empty={`Company zone (${cityOf(zone)})`} value={teamZones[d.id] || ''} onChange={(v) => setTeamZones((m) => ({ ...m, [d.id]: v }))} />
                </div>
              </div>
            ))}
          </div>
        )}
        {assignMode === 'everyone' && !depts.length && <div className="note">No teams yet. Add teams on People to give them their own shifts later.</div>}
        <div className="fld" style={{ maxWidth: 220 }}><label htmlFor="wh-from">Starts from</label>
          <input id="wh-from" type="date" className="in mono" min={today} value={effectiveFrom} onChange={(e) => setEffectiveFrom(e.target.value)} />
          <span className="note">{effectiveFrom ? fmtDay(effectiveFrom, prefs, { weekday: true }) : ''}. Past days and reports don’t change.</span>
        </div>
      </>
    );
  };

  const foot = (
    <>
      <span className="note" style={{ marginRight: 'auto' }}>Nothing is saved until you finish.</span>
      {step === 0 ? <button type="button" className="btn" onClick={onClose}>Cancel</button> : <button type="button" className="btn" disabled={busy} onClick={() => setStep((s) => s - 1)}>Back</button>}
      {step < STEPS.length - 1
        ? <button type="button" className="btn p" onClick={next}>Next</button>
        : <button type="button" className="btn p" disabled={busy} onClick={() => void confirmFinish()}>{busy ? 'Saving…' : 'Finish'}</button>}
    </>
  );

  return frame(
    <>
      <div style={{ display: 'flex', gap: 4 }} aria-hidden="true">
        {STEPS.map((_, i) => <span key={i} style={{ flex: 1, height: 4, borderRadius: 2, background: i <= step ? 'var(--lime)' : 'var(--line2)' }} />)}
      </div>
      <div>
        <div className="note">Step {step + 1} of {STEPS.length}</div>
        <h2 ref={headRef} tabIndex={-1} style={{ fontSize: 18, outline: 'none' }}>{STEPS[step]}</h2>
      </div>
      {stepBody()}
    </>,
    foot,
  );
}
