'use client';

// Schedule (prototype pSchedule): today's attendance and adherence, the week's
// shifts with templates and publishing, and leave / swap requests.
// Real-time adherence needs a phone or helpdesk connection (not built yet).

import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore } from '@/store/auth';
import { useAccess } from '@/lib/useAccess';
import { Chips, Icon, Kpis, PageHead, Who, downloadText, toCsv, useUI } from '@/components/ui';
import { MigrationNote } from '@/components/portal';
import { useTimeDisplay } from '@/lib/useTimeDisplay';
import { zoneCity } from '@/lib/format';
import ShiftCheckCard from '@/components/ShiftCheckCard';

type DayShift = {
  kind: 'shift' | 'off' | 'leave'; start: string | null; end: string | null; source: string; excused: boolean; note: string | null;
  /** Zone the hours are written in; startUtc/endUtc are the exact instants. */
  timeZone?: string; startUtc?: string | null; endUtc?: string | null; templateName?: string | null; clientName?: string | null;
};
type Att = { status: string; tone: string; checkIn: string | null; checkOut: string | null; lateMin: number; earlyMin: number; workedMin: number; breakMin: number; adherencePct: number | null; live: boolean };
type Person = { id: string; name: string; email: string; department: string | null };
type Today = { view: 'today'; date: string; today: string; canEdit: boolean; migrated: boolean; people: Array<Person & { shift: DayShift; attendance: Att }> };
type Req = { id: string; kind: 'leave' | 'shift_swap'; work_date: string; reason: string; status: string; employee_id: string; employee_name: string; swap_with_name: string | null; decision_note: string | null };
type Week = {
  view: 'week'; start: string; dates: string[]; today: string; canEdit: boolean; migrated: boolean;
  workspace: { shiftStart: string; shiftEnd: string; workDays: number[] };
  published: { at: string; by: string | null } | null;
  people: Array<Person & { days: DayShift[] }>;
  requests: Req[];
};

const TABS = ['Today', 'Week', 'Real-time adherence'] as const;
type Tab = (typeof TABS)[number];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const addDays = (d: string, n: number) => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const SOURCE: Record<string, string> = {
  day: 'Changed for this day', weekly: 'Weekly schedule', profile: 'Shift type on People', workspace: 'Workspace shift',
  'person-template': 'Shift assigned to this person', 'team-template': 'Team shift', 'workspace-template': 'Shift for everyone',
  client: 'Follows client hours',
};

export default function SchedulePage() {
  const { token } = useAuthStore();
  const { access } = useAccess();
  const { modal, toast } = useUI();
  const [tab, setTab] = useState<Tab>('Today');
  const [date, setDate] = useState<string | null>(null);
  const [weekStart, setWeekStart] = useState<string | null>(null);
  const [today, setToday] = useState<Today | null>(null);
  const [week, setWeek] = useState<Week | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const td = useTimeDisplay();
  // Times follow the viewer's choice (my / workspace / shift time) and the workspace locale.
  const time = (iso: string | null, shiftZone?: string) => (iso ? td.time(iso, td.zoneFor(shiftZone)) : '—');
  const dayHead = (d: string) => td.day(d, { short: true });
  const longDay = (d: string) => td.day(d, { weekday: true });
  /** "7:00 PM – 3:00 AM +1" for a shift starting on `date`; overnight shifts stay one span. */
  const cell = (s: DayShift, date?: string) => {
    if (s.kind === 'leave') return 'Leave';
    if (s.kind !== 'shift') return 'Off';
    if (s.startUtc && s.endUtc) return td.span(s.startUtc, s.endUtc, td.zoneFor(s.timeZone), date);
    return s.start && s.end ? `${td.clock(s.start)} – ${td.clock(s.end)}` : 'Shift';
  };
  const zoneNote = (s: DayShift) => [SOURCE[s.source] || s.source, s.clientName || s.templateName, s.timeZone ? `${zoneCity(s.timeZone)} time` : ''].filter(Boolean).join(' · ');

  const load = useCallback(async () => {
    if (!token || tab === 'Real-time adherence') return;
    setLoading(true);
    try {
      if (tab === 'Today') setToday(await apiFetch<Today>(`/api/schedule?view=today${date ? `&date=${date}` : ''}`, { token, expect: 'json' }));
      else setWeek(await apiFetch<Week>(`/api/schedule?view=week${weekStart ? `&start=${weekStart}` : ''}`, { token, expect: 'json' }));
      setError('');
    } catch (e: any) { setError(e?.message || 'Couldn’t load the schedule'); }
    finally { setLoading(false); }
  }, [token, tab, date, weekStart]);
  useEffect(() => { void load(); }, [load]);

  const call = async (method: 'PUT' | 'POST', body: object, done: string) => {
    try {
      await apiFetch('/api/schedule', { token: token || undefined, method, expect: 'json', body: JSON.stringify(body) });
      toast(done);
      await load();
      return true;
    } catch (e: any) { toast(e?.message || 'Couldn’t save', 'warn'); return false; }
  };

  // ---------------------------------------------------------------- Today
  const markLeave = (p: Person, d: string) => modal({
    title: `Mark ${p.name} on leave · ${longDay(d)}`,
    body: <div className="fld"><label htmlFor="ml-n">Note (optional)</label><input id="ml-n" className="in" name="note" placeholder="e.g. Sick leave, called in" /></div>,
    ok: 'Mark leave',
    onOk: async (v) => ((await call('PUT', { employeeId: p.id, date: d, kind: 'leave', note: v.note || 'Leave' }, `${p.name} marked on leave`)) ? undefined : false),
  });
  const excuse = (p: Person, d: string, what: string) => modal({
    title: `Excuse ${p.name} · ${what.toLowerCase()}`,
    body: (
      <>
        <p className="sub" style={{ margin: 0 }}>It stays in the attendance record with your note, and no longer counts as {what.toLowerCase()}.</p>
        <div className="fld"><label htmlFor="ex-n">Note</label><input id="ex-n" className="in" name="note" placeholder="e.g. Power cut, told the team lead" /></div>
      </>
    ),
    ok: 'Excuse',
    onOk: async (v) => ((await call('POST', { action: 'excuse', employeeId: p.id, date: d, note: v.note || 'Excused' }, 'Excused')) ? undefined : false),
  });

  const todayBody = () => {
    if (!today) return null;
    const rows = today.people.filter((p) => p.shift.kind === 'shift' || p.attendance.workedMin > 0);
    const n = (s: string) => rows.filter((r) => r.attendance.status === s).length;
    const present = rows.filter((r) => r.attendance.adherencePct != null);
    const avg = present.length ? Math.round(present.reduce((a, r) => a + (r.attendance.adherencePct || 0), 0) / present.length) : null;
    const leave = today.people.filter((p) => p.shift.kind === 'leave').length;
    const exportCsv = () => downloadText(`attendance-${today.date}.csv`, toCsv([
      ['Person', 'Email', 'Team', 'Shift', 'Status', 'Check-in', 'Check-out', 'Late (min)', 'Left early (min)', 'Worked (min)', 'Break (min)', 'Adherence %', 'Note'],
      ...today.people.map((p) => [p.name, p.email, p.department || '', cell(p.shift, today.date), p.attendance.status, time(p.attendance.checkIn, p.shift.timeZone), time(p.attendance.checkOut, p.shift.timeZone), p.attendance.lateMin, p.attendance.earlyMin, p.attendance.workedMin, p.attendance.breakMin, p.attendance.adherencePct ?? '', p.shift.note || '']),
    ]));
    return (
      <>
        {today.canEdit && <ShiftCheckCard onReview={() => setTab('Week')} />}
        <div className="row" style={{ gap: 8 }}>
          <button type="button" className="btn sm" aria-label="Previous day" onClick={() => setDate(addDays(today.date, -1))}>‹</button>
          <span className="sub mono">{longDay(today.date)}</span>
          <button type="button" className="btn sm" aria-label="Next day" disabled={today.date >= today.today} onClick={() => setDate(addDays(today.date, 1))}>›</button>
          <span style={{ flex: 1 }} />
          <button type="button" className="btn sm" onClick={exportCsv}><Icon name="download" size={13} />Export</button>
        </div>
        <Kpis items={[
          { label: 'Scheduled', value: String(rows.filter((r) => r.shift.kind === 'shift').length), delta: leave ? `${leave} on leave` : undefined, deltaColor: 'var(--ink2)' },
          { label: 'On time', value: String(n('On time') + n('In progress')), valueColor: 'var(--green)' },
          { label: 'Late · left early', value: `${n('Late')} · ${n('Left early')}`, valueColor: 'var(--amber)' },
          { label: 'Absent', value: String(n('Absent')), valueColor: 'var(--danger)' },
          { label: 'Schedule adherence', value: avg == null ? '—' : `${avg}%`, delta: 'target 90%', deltaColor: 'var(--ink2)' },
        ]} />
        <section className="card">
          <div className="hd"><h2>Attendance · {longDay(today.date)}</h2><span className="note">Shift days start at shift start, so nights crossing midnight stay on one day</span></div>
          <div className="scroll">
            <table className="stack">
              <thead><tr><th>Person</th><th>Shift</th><th>Check-in</th><th>Status</th><th>Breaks</th><th style={{ textAlign: 'right' }}>Adherence</th><th><span className="sr">Actions</span></th></tr></thead>
              <tbody>
                {today.people.map((p) => {
                  const a = p.attendance;
                  const adh = a.adherencePct;
                  return (
                    <tr key={p.id}>
                      <td><Who name={p.name} detail={p.department || ''} /></td>
                      <td className="mono" title={zoneNote(p.shift)}>{cell(p.shift, today.date)}</td>
                      <td className="sub">{a.checkIn ? `${time(a.checkIn, p.shift.timeZone)}${a.lateMin > 10 ? ` · ${a.lateMin} min late` : ''}` : a.status === 'Absent' ? 'No check-in' : '—'}</td>
                      <td><span className={`pill ${a.tone}`}>{a.status}</span>{p.shift.excused && <span className="note"> · excused</span>}</td>
                      <td className="sub">{a.breakMin ? `${a.breakMin} min` : '—'}</td>
                      <td className="mono" style={{ textAlign: 'right', color: adh == null ? 'inherit' : adh >= 90 ? 'var(--green)' : adh >= 75 ? 'var(--amber)' : 'var(--danger)' }}>{adh == null ? '—' : `${adh}%`}</td>
                      <td style={{ textAlign: 'right' }}>
                        {today.canEdit && a.status === 'Absent' && <button type="button" className="btn sm" onClick={() => markLeave(p, today.date)}>Mark leave</button>}
                        {today.canEdit && (a.status === 'Late' || a.status === 'Left early') && !p.shift.excused && <button type="button" className="btn sm" onClick={() => excuse(p, today.date, a.status)}>Excuse</button>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      </>
    );
  };

  // ---------------------------------------------------------------- Week
  const editShift = (p: Person, d: string, s: DayShift) => modal({
    title: `${p.name} · ${longDay(d)}`,
    body: (
      <>
        <div className="fld"><label htmlFor="se-k">Shift</label>
          <select id="se-k" className="in" name="kind" defaultValue={s.kind}><option value="shift">Working</option><option value="off">Day off</option><option value="leave">Leave</option></select></div>
        <div className="grid" style={{ gridTemplateColumns: '1fr 1fr', gap: 10 }}>
          <div className="fld"><label htmlFor="se-s">Starts{s.timeZone ? ` (${zoneCity(s.timeZone)} time)` : ''}</label><input id="se-s" className="in mono" type="time" name="start" defaultValue={(s.start || week?.workspace.shiftStart || access?.settings.shiftStart || '').slice(0, 5)} /></div>
          <div className="fld"><label htmlFor="se-e">Ends</label><input id="se-e" className="in mono" type="time" name="end" defaultValue={(s.end || week?.workspace.shiftEnd || access?.settings.shiftEnd || '').slice(0, 5)} /></div>
        </div>
        <label className="row" style={{ gap: 8, fontSize: 13 }}><input type="checkbox" name="reset" /> Go back to {p.name.split(' ')[0]}’s usual shift</label>
        <div className="note">Now: {cell(s, d)} ({zoneNote(s)}). Changing a day puts the week back into draft.</div>
      </>
    ),
    ok: 'Save shift',
    onOk: async (v) => ((await call('PUT', v.reset ? { employeeId: p.id, date: d, reset: true } : { employeeId: p.id, date: d, kind: v.kind, start: v.start, end: v.end }, 'Shift saved')) ? undefined : false),
  });

  const applyTemplate = () => {
    if (!week) return;
    const teams = [...new Set(week.people.map((p) => p.department).filter(Boolean))] as string[];
    modal({
      title: 'Apply a shift template',
      body: (
        <>
          <div className="grid" style={{ gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div className="fld"><label htmlFor="tp-s">Starts</label><input id="tp-s" className="in mono" type="time" name="startTime" defaultValue={week.workspace.shiftStart} /></div>
            <div className="fld"><label htmlFor="tp-e">Ends</label><input id="tp-e" className="in mono" type="time" name="endTime" defaultValue={week.workspace.shiftEnd} /></div>
          </div>
          <div className="fld"><span className="note">Working days (the rest become days off)</span>
            <div className="row" style={{ gap: 10 }}>{[1, 2, 3, 4, 5, 6, 0].map((d) => (
              <label key={d} className="row" style={{ gap: 4, fontSize: 13 }}><input type="checkbox" name={`d${d}`} defaultChecked={week.workspace.workDays.includes(d)} />{DAYS[d]}</label>
            ))}</div></div>
          <div className="fld"><label htmlFor="tp-t">Apply to</label>
            <select id="tp-t" className="in" name="team"><option value="">Everyone scheduled</option>{teams.map((t) => <option key={t}>{t}</option>)}</select></div>
          <div className="note">Week of {longDay(week.start)}. Leave already approved is replaced, so check the leave list first.</div>
        </>
      ),
      ok: 'Apply',
      onOk: async (v) => {
        const days = [0, 1, 2, 3, 4, 5, 6].filter((d) => v[`d${d}`]);
        if (!days.length) { toast('Pick at least one working day', 'warn'); return false; }
        const ids = week.people.filter((p) => !v.team || p.department === v.team).map((p) => p.id);
        return (await call('POST', { action: 'template', start: week.start, employeeIds: ids, startTime: v.startTime, endTime: v.endTime, days }, `Template applied to ${ids.length} ${ids.length === 1 ? 'person' : 'people'}`)) ? undefined : false;
      },
    });
  };

  const publish = () => week && modal({
    title: `Publish the week of ${longDay(week.start)}?`,
    body: <p className="sub" style={{ margin: 0 }}>Everyone with a shift this week gets their schedule in Messages and in the desktop app.</p>,
    ok: week.published ? 'Re-publish' : 'Publish to team',
    onOk: async () => ((await call('POST', { action: 'publish', start: week.start }, 'Schedule published')) ? undefined : false),
  });

  const decide = (r: Req, status: 'approved' | 'denied') => modal({
    title: `${status === 'approved' ? 'Approve' : 'Decline'} ${r.kind === 'leave' ? 'leave' : 'swap'} · ${r.employee_name}`,
    body: (
      <>
        {status === 'approved' && <p className="sub" style={{ margin: 0 }}>{r.kind === 'leave' ? `${longDay(r.work_date)} becomes leave on the schedule.` : `${r.employee_name.split(' ')[0]} and ${r.swap_with_name} swap shifts on ${longDay(r.work_date)}.`}</p>}
        <div className="fld"><label htmlFor="lv-n">{status === 'denied' ? 'Reason (shared with the employee)' : 'Note (optional)'}</label><textarea id="lv-n" className="in" name="note" rows={2} style={{ height: 'auto', padding: 10 }} /></div>
      </>
    ),
    ok: status === 'approved' ? 'Approve' : 'Decline',
    danger: status === 'denied',
    onOk: async (v) => {
      try {
        await apiFetch('/api/requests', { token: token || undefined, method: 'PATCH', expect: 'json', body: JSON.stringify({ id: r.id, status, note: v.note || '' }) });
        toast(status === 'approved' ? 'Approved and added to the schedule' : 'Declined');
        await load();
      } catch (e: any) { toast(e?.message || 'Couldn’t save the decision', 'warn'); return false; }
    },
  });

  const weekBody = () => {
    if (!week) return null;
    const cover = week.dates.map((_, i) => week.people.filter((p) => p.days[i]?.kind === 'shift').length);
    const exportCsv = () => downloadText(`schedule-${week.start}.csv`, toCsv([
      ['Person', 'Email', 'Team', ...week.dates.map(dayHead)],
      ...week.people.map((p) => [p.name, p.email, p.department || '', ...p.days.map((s, i) => cell(s, week.dates[i]))]),
    ]));
    return (
      <>
        <section className="card">
          <div className="hd">
            <div className="row" style={{ gap: 8 }}>
              <button type="button" className="btn sm" aria-label="Previous week" onClick={() => setWeekStart(addDays(week.start, -7))}>‹</button>
              <h2>Week of {longDay(week.start)}</h2>
              <button type="button" className="btn sm" aria-label="Next week" onClick={() => setWeekStart(addDays(week.start, 7))}>›</button>
              {week.published ? <span className="pill g">Published</span> : <span className="pill a">Draft</span>}
            </div>
            <div className="row">
              <button type="button" className="btn sm" onClick={exportCsv}><Icon name="download" size={13} />Export</button>
              {week.canEdit && <button type="button" className="btn sm" onClick={applyTemplate}><Icon name="copy" size={13} />Apply template</button>}
              {week.canEdit && <button type="button" className="btn sm p" onClick={publish}>{week.published ? 'Re-publish' : 'Publish to team'}</button>}
            </div>
          </div>
          <div className="scroll">
            <table>
              <thead><tr><th>Person</th>{week.dates.map((d) => <th key={d} style={{ textAlign: 'center' }}>{dayHead(d)}</th>)}</tr></thead>
              <tbody>
                {week.people.map((p) => (
                  <tr key={p.id}>
                    <td style={{ whiteSpace: 'nowrap' }}><b style={{ fontWeight: 500 }}>{p.name}</b></td>
                    {p.days.map((s, i) => (
                      <td key={i} style={{ textAlign: 'center', padding: 6 }}>
                        <button type="button" className="mono" disabled={!week.canEdit} onClick={() => editShift(p, week.dates[i], s)} title={zoneNote(s)}
                          aria-label={`${p.name}, ${longDay(week.dates[i])}: ${cell(s, week.dates[i])}`}
                          style={{
                            width: '100%', minWidth: 124, height: 34, borderRadius: 7, fontSize: 11.5,
                            border: `1px ${s.kind === 'off' ? 'dashed var(--line2)' : 'solid var(--line2)'}`,
                            background: s.kind === 'off' ? 'transparent' : s.kind === 'leave' ? 'var(--warning-soft)' : 'var(--s3)',
                            color: s.kind === 'off' ? 'var(--mute)' : s.kind === 'leave' ? 'var(--amber)' : 'var(--ink)',
                            fontWeight: s.source === 'day' ? 600 : 400,
                          }}>{cell(s, week.dates[i])}</button>
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="hd" style={{ borderTop: '1px solid var(--line-soft)', borderBottom: 0 }}>
            <span className="note">Coverage per day: {week.dates.map((d, i) => `${dayHead(d)} ${cover[i]}`).join(' · ')}. Bold shifts were changed for that day.</span>
          </div>
        </section>
        <section className="card">
          <div className="hd"><h2>Swap and leave requests</h2></div>
          <div className="list">
            {week.requests.length ? week.requests.map((r) => (
              <div key={r.id} className="li">
                <span style={{ flex: 1 }}>
                  <b style={{ fontWeight: 500 }}>{r.employee_name}</b> {r.kind === 'leave' ? 'asks for leave' : <>→ {r.swap_with_name || 'a colleague'}</>} · {longDay(r.work_date)}
                  <span className="note" style={{ display: 'block' }}>{r.reason}{r.decision_note ? ` · “${r.decision_note}”` : ''}</span>
                </span>
                {r.status === 'pending'
                  ? <><button type="button" className="btn sm p" onClick={() => decide(r, 'approved')}>Approve</button><button type="button" className="btn sm" onClick={() => decide(r, 'denied')}>Decline</button></>
                  : <span className={`pill ${r.status === 'approved' ? 'g' : r.status === 'denied' ? 'r' : 'n'}`}>{r.status === 'approved' ? 'Approved' : r.status === 'denied' ? 'Declined' : 'Withdrawn'}</span>}
              </div>
            )) : <div className="empty">No requests. Employees ask for leave or a swap from their Timesheet.</div>}
          </div>
        </section>
      </>
    );
  };

  const data = tab === 'Today' ? today : week;
  return (
    <>
      <PageHead sub={`Shifts, attendance and adherence${access ? ` · report day ${td.clock(access.settings.shiftStart)} – ${td.clock(access.settings.shiftEnd)}, ${zoneCity(access.settings.timezone)} time` : ''} · times in ${zoneCity(td.zone)} time`} title="Schedule" />
      <Chips options={TABS.map((t) => [t, undefined] as const)} value={tab} onChange={setTab} />
      {data && !data.migrated && <MigrationNote file="migrations/20261205_workforce.sql" />}
      {tab === 'Real-time adherence'
        ? <div className="card empty">Connect a phone or helpdesk system (Zendesk, Five9, Genesys, Amazon Connect) to compare their status with the desktop in real time. These connections aren’t available yet; they arrive with Developers &amp; API.</div>
        : error ? <div className="card empty">{error}</div>
        : !data || loading && !data ? <div className="empty">Loading the schedule…</div>
        : tab === 'Today' ? todayBody() : weekBody()}
    </>
  );
}
