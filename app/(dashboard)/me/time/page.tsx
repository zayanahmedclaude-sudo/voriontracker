'use client';

// Timesheet with correction, leave and swap requests (prototype pMeTime).
// Shifts come from the schedule; worked time includes approved adjustments.

import { useState } from 'react';
import { apiFetch } from '@/lib/api-client';
import { Icon, Kpis, PageHead, downloadText, hm, toCsv, useUI } from '@/components/ui';
import { useTimeDisplay } from '@/lib/useTimeDisplay';
import { csvTimestamp, fmtClock, zoneShort } from '@/lib/format';
import { MigrationNote, dayLabel, timeIn, usePortal, type EmployeeRequest, type PortalDay, type PortalSettings } from '@/components/portal';

type DayShift = { kind: 'shift' | 'off' | 'leave'; start: string | null; end: string | null; note: string | null };
type WeekData = {
  today: string; start: string; end: string; target: number; settings: PortalSettings;
  days: PortalDay[]; corrections: EmployeeRequest[]; migrated: boolean;
  shifts?: Array<DayShift | undefined>; adjustments?: Record<string, number>; leave?: EmployeeRequest[];
  colleagues?: Array<{ id: string; name: string }>;
};
const shiftCell = (s?: DayShift) => (!s ? '—' : s.kind === 'shift' ? `${s.start}–${s.end}` : s.kind === 'leave' ? 'Leave' : 'Off');

const addDays = (date: string, n: number) => {
  const d = new Date(date + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const hhmm = (iso: string | null, tz: string) =>
  iso ? new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: tz }).format(new Date(iso)) : '';

export default function TimesheetPage() {
  const [start, setStart] = useState<string | null>(null);
  const { data, error, loading, reload, token } = usePortal<WeekData>(`/api/me?view=week${start ? `&start=${start}` : ''}`);
  const { modal, toast } = useUI();
  const td = useTimeDisplay();

  if (loading && !data) return <div className="empty">Loading your timesheet…</div>;
  if (error || !data) return <div className="empty">{error || 'Couldn’t load your timesheet'}</div>;
  const tz = data.settings.timezone;
  const adj = (date: string) => data.adjustments?.[date] || 0;
  const worked = data.days.filter((d) => !d.future && d.workedMin > 0);
  const total = worked.reduce((a, d) => a + d.workedMin, 0) + Object.values(data.adjustments || {}).reduce((a, b) => a + b, 0);
  const idle = worked.reduce((a, d) => a + d.idleMin, 0);
  const starts = worked.map((d) => d.startedAt).filter(Boolean) as string[];
  const avgStart = (() => {
    if (!starts.length) return '—';
    // Average minutes after the shift start, so an evening shift ending after midnight averages correctly.
    const [sh, sm] = data.settings.shiftStart.split(':').map(Number);
    const offs = starts.map((iso) => {
      const [h, m] = hhmm(iso, tz).split(':').map(Number);
      return ((h * 60 + m) - (sh * 60 + sm) + 1440 + 720) % 1440 - 720;
    });
    const avg = Math.round(offs.reduce((a, b) => a + b, 0) / offs.length);
    const mins = (sh * 60 + sm + avg + 1440) % 1440;
    const h = Math.floor(mins / 60), m = mins % 60;
    return `${fmtClock(`${h}:${m}`, td.prefs)} ${zoneShort(tz)}`;
  })();
  const corrFor = (date: string) => data.corrections.find((c) => c.work_date === date && c.status !== 'cancelled');
  const leaveFor = (date: string) => (data.leave || []).find((c) => c.work_date === date && c.status !== 'cancelled');
  const shiftFor = (i: number) => data.shifts?.[i];

  const askLeave = (date: string, kind: 'leave' | 'shift_swap') => modal({
    title: `${kind === 'leave' ? 'Request leave' : 'Swap your shift'} · ${dayLabel(date)}`,
    body: (
      <>
        {kind === 'shift_swap' && (
          <div className="fld"><label htmlFor="lv-w">Swap with</label>
            <select id="lv-w" className="in" name="with">{(data.colleagues || []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></div>
        )}
        <div className="fld"><label htmlFor="lv-r">Reason</label>
          <textarea id="lv-r" className="in" name="reason" rows={3} placeholder={kind === 'leave' ? 'e.g. Family wedding' : 'e.g. Doctor’s appointment; agreed with them'} style={{ height: 'auto', padding: 10 }} /></div>
        <div className="note">Your manager decides in Schedule. You’ll get the answer in Messages.</div>
      </>
    ),
    ok: 'Send request',
    onOk: async (v) => {
      if (!String(v.reason || '').trim()) { toast('Add a short reason', 'warn'); return false; }
      try {
        await apiFetch('/api/me/requests', { token: token || undefined, method: 'POST', expect: 'json', body: JSON.stringify({ kind, workDate: date, swapWith: v.with, reason: v.reason }) });
        toast(kind === 'leave' ? 'Leave request sent' : 'Swap request sent');
        void reload();
      } catch (e: any) { toast(e?.message || 'Couldn’t send the request', 'warn'); return false; }
    },
  });
  const onTrack = total >= data.target * Math.max(1, worked.length) * 0.95;
  const isCurrentWeek = data.end >= data.today;

  const request = (d: PortalDay) => modal({
    title: `Request a correction · ${dayLabel(d.date)}`,
    body: (
      <>
        <div className="grid" style={{ gridTemplateColumns: '1fr 1fr', gap: 10 }}>
          <div className="fld"><label htmlFor="co-s">Actual start</label><input id="co-s" className="in" type="time" name="start" defaultValue={hhmm(d.startedAt, tz) || data.settings.shiftStart} /></div>
          <div className="fld"><label htmlFor="co-e">Actual end</label><input id="co-e" className="in" type="time" name="end" defaultValue={hhmm(d.endedAt, tz)} /></div>
        </div>
        <div className="fld"><label htmlFor="co-r">Reason</label>
          <textarea id="co-r" className="in" name="reason" rows={3} placeholder="e.g. My agent was offline during a client call" style={{ height: 'auto', padding: 10 }} /></div>
        <div className="note">Times are in {tz}. Your manager sees this request in Timesheets.</div>
      </>
    ),
    ok: 'Send request',
    onOk: async (v) => {
      if (!String(v.reason || '').trim()) { toast('Add a short reason', 'warn'); return false; }
      if (!v.start || !v.end) { toast('Enter both times', 'warn'); return false; }
      try {
        await apiFetch('/api/me/requests', { token: token || undefined, method: 'POST', expect: 'json', body: JSON.stringify({ kind: 'timesheet_correction', workDate: d.date, start: v.start, end: v.end, reason: v.reason }) });
        toast('Correction request sent to your manager');
        void reload();
      } catch (e: any) { toast(e?.message || 'Couldn’t send the request', 'warn'); return false; }
    },
  });

  const withdraw = async (c: EmployeeRequest) => {
    try {
      await apiFetch('/api/me/requests', { token: token || undefined, method: 'PATCH', expect: 'json', body: JSON.stringify({ id: c.id, cancel: true }) });
      toast('Request withdrawn');
      void reload();
    } catch (e: any) { toast(e?.message || 'Couldn’t withdraw', 'warn'); }
  };

  const download = () => downloadText(`my-timesheet-${data.start}.csv`, toCsv([
    ['Day', 'Shift', 'Start', 'End', 'Worked', 'Adjustment', 'Break', 'Idle', 'Activity', 'Correction', 'Time zone', 'Start (UTC ISO)', 'End (UTC ISO)'],
    ...data.days.filter((d) => !d.future).map((d) => {
      const c = corrFor(d.date);
      const i = data.days.indexOf(d);
      return [d.date, shiftCell(shiftFor(i)), hhmm(d.startedAt, tz), d.inProgress ? 'in progress' : hhmm(d.endedAt, tz), hm(d.workedMin), adj(d.date) ? `${adj(d.date)} min` : '', hm(d.breakMin), hm(d.idleMin),
        d.activityPct == null ? '' : `${d.activityPct}%`, c ? `${c.status}: ${c.requested_start}–${c.requested_end}` : '',
        tz, csvTimestamp(d.startedAt), d.inProgress ? '' : csvTimestamp(d.endedAt)];
    }),
  ]));

  return (
    <>
      <PageHead
        sub={`Week of ${dayLabel(data.start)} – ${dayLabel(data.end)} · target ${hm(data.target).replace(' 00m', '')} a shift`}
        title="Timesheet"
        right={<>
          <button type="button" className="btn sm" aria-label="Previous week" onClick={() => setStart(addDays(data.start, -7))}>‹</button>
          <button type="button" className="btn sm" aria-label="Next week" disabled={data.start > addDays(data.today, 21)} onClick={() => setStart(addDays(data.start, 7))}>›</button>
          <button type="button" className="btn" onClick={download}><Icon name="download" size={14} />Download</button>
        </>}
      />
      {!data.migrated && <MigrationNote file="migrations/20261204_employee_requests.sql" />}
      <Kpis items={[
        { label: 'This week', value: hm(total), delta: worked.length ? (onTrack ? 'on track' : `${worked.length} shift${worked.length === 1 ? '' : 's'} so far`) : 'no shifts yet', deltaColor: onTrack && worked.length ? 'var(--green)' : 'var(--ink2)' },
        { label: 'Average start', value: avgStart },
        { label: 'Idle time', value: hm(idle), delta: total ? `${((idle / total) * 100).toFixed(1)}% of tracked time` : undefined },
      ]} />
      <section className="card">
        <div className="scroll">
          <table className="stack">
            <thead><tr><th>Day</th><th>Shift</th><th>Start</th><th>End</th><th style={{ textAlign: 'right' }}>Worked</th><th>Break</th><th>Idle</th><th>Status</th><th><span className="sr">Actions</span></th></tr></thead>
            <tbody>
              {data.days.map((d, i) => {
                const c = corrFor(d.date);
                const lv = leaveFor(d.date);
                const sh = shiftFor(i);
                const off = !d.future && d.workedMin === 0 && !d.inProgress;
                const scheduledOff = sh ? sh.kind !== 'shift' : off;
                const status = c?.status === 'pending' ? <span className="pill a">Correction pending</span>
                  : c?.status === 'approved' ? <span className="pill g" title={c.decision_note || ''}>Corrected {c.requested_start}–{c.requested_end}</span>
                  : c?.status === 'denied' ? <span className="pill r" title={c.decision_note || ''}>Correction not approved</span>
                  : lv?.status === 'pending' ? <span className="pill a">{lv.kind === 'leave' ? 'Leave requested' : `Swap with ${lv.swap_with_name || 'colleague'} requested`}</span>
                  : sh?.kind === 'leave' ? <span className="pill vv">On leave</span>
                  : d.future ? <span className="pill n">{sh?.kind === 'off' ? 'Day off' : 'Upcoming'}</span>
                  : d.inProgress ? <span className="pill b">In progress</span>
                  : off && scheduledOff ? <span className="pill n">Day off</span>
                  : off ? (d.date === data.today ? <span className="pill n">Not started</span> : <span className="pill r">No time recorded</span>)
                  : <span className="pill g">Recorded</span>;
                return (
                  <tr key={d.date}>
                    <td style={{ fontWeight: 500 }}>{dayLabel(d.date)}</td>
                    <td className="mono sub">{sh?.kind === 'shift' && sh.start && sh.end ? `${td.clock(sh.start)}–${td.clock(sh.end)}${sh.end <= sh.start ? ' +1' : ''}` : shiftCell(sh)}</td>
                    <td className="mono">{d.future || off ? '—' : timeIn(d.startedAt, td.zone, td.prefs)}</td>
                    <td className="mono">{d.future || off ? '—' : d.inProgress ? 'now' : timeIn(d.endedAt, td.zone, td.prefs)}</td>
                    <td className="mono" style={{ textAlign: 'right' }}>{d.future ? '—' : hm(d.workedMin)}{adj(d.date) ? <span className="note" style={{ display: 'block' }}>{adj(d.date) > 0 ? '+' : '−'}{hm(Math.abs(adj(d.date)))} approved</span> : null}</td>
                    <td className="sub">{d.future || off ? '—' : hm(d.breakMin)}</td>
                    <td className="sub">{d.future || off ? '—' : hm(d.idleMin)}</td>
                    <td>{status}</td>
                    <td style={{ textAlign: 'right' }}>
                      {!data.migrated ? null
                        : lv?.status === 'pending' ? <button type="button" className="btn sm gh" onClick={() => withdraw(lv)}>Withdraw</button>
                        : d.future || d.date === data.today ? (sh?.kind === 'shift' && !lv ? (
                          <span className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>
                            <button type="button" className="btn sm" onClick={() => askLeave(d.date, 'leave')}>Request leave</button>
                            {(data.colleagues || []).length > 0 && <button type="button" className="btn sm gh" onClick={() => askLeave(d.date, 'shift_swap')}>Swap</button>}
                          </span>) : null)
                        : c?.status === 'pending' ? <button type="button" className="btn sm gh" onClick={() => withdraw(c)}>Withdraw</button>
                        : c?.status === 'approved' ? null
                        : <button type="button" className="btn sm" onClick={() => request(d)}>Request correction</button>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
      <div className="note">Times come from the desktop app and are shown in {tz}. An approved correction is kept with your timesheet; it doesn’t rewrite the tracked data.</div>
    </>
  );
}
