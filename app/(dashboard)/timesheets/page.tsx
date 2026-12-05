'use client';

// Timesheets (prototype pTimesheets): manual time, corrections, leave and
// swaps, disputes and screenshot deletions sent from the employee portal.
// Every decision keeps a history and is messaged to the employee.

import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore } from '@/store/auth';
import { useAccess } from '@/lib/useAccess';
import { Chips, Icon, PageHead, Who, downloadText, toCsv, useUI } from '@/components/ui';
import { useTimeDisplay } from '@/lib/useTimeDisplay';

type Kind = 'timesheet_correction' | 'manual_time' | 'leave' | 'shift_swap' | 'score_dispute' | 'screenshot_delete';
type Row = {
  id: string; kind: Kind;
  work_date: string | null; requested_start: string | null; requested_end: string | null; minutes: number | null; adjust_minutes: number | null;
  screenshot_id: string | null; screenshot_captured_at: string | null; screenshot_app: string | null; screenshot_thumb: string | null;
  subject: string | null; reason: string; status: string; decision_note: string | null; decided_at: string | null; decided_by_name: string | null;
  swap_with_name: string | null; created_by: string | null; created_by_name: string | null; history: Array<{ t: string; at: string }> | null;
  created_at: string; employee_id: string; employee_name: string; employee_email: string;
};
type Data = { migrated: boolean; canDecide: boolean; canAdd?: boolean; canDeleteShots: boolean; rows: Row[] };
type Person = { id: string; name: string };

const KIND: Record<Kind, string> = {
  timesheet_correction: 'Correction', manual_time: 'Manual time', leave: 'Leave', shift_swap: 'Shift swap',
  score_dispute: 'Dispute', screenshot_delete: 'Screenshot deletion',
};
const TABS = ['Pending', 'Leave & swaps', 'Disputes', 'Screenshot deletions', 'History'] as const;
type Tab = (typeof TABS)[number];
const inTab = (r: Row, tab: Tab) => {
  if (tab === 'History') return r.status !== 'pending';
  if (r.status !== 'pending') return false;
  if (tab === 'Pending') return r.kind === 'timesheet_correction' || r.kind === 'manual_time';
  if (tab === 'Leave & swaps') return r.kind === 'leave' || r.kind === 'shift_swap';
  if (tab === 'Disputes') return r.kind === 'score_dispute';
  return r.kind === 'screenshot_delete';
};
const STATUS_PILL: Record<string, [string, string]> = { pending: ['a', 'Pending'], approved: ['g', 'Approved'], denied: ['r', 'Not approved'], cancelled: ['n', 'Withdrawn'] };
const spanMin = (a: string, b: string) => {
  const [ah, am] = a.split(':').map(Number), [bh, bm] = b.split(':').map(Number);
  const d = bh * 60 + bm - (ah * 60 + am);
  return d > 0 ? d : d + 1440;
};
const signed = (m: number) => `${m >= 0 ? '+' : '−'}${Math.abs(m)} min`;

export default function TimesheetsPage() {
  const { token, user } = useAuthStore();
  const { access, refresh } = useAccess();
  const { modal, toast } = useUI();
  const [tab, setTab] = useState<Tab>('Pending');
  const [data, setData] = useState<Data | null>(null);
  const [people, setPeople] = useState<Person[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const td = useTimeDisplay();
  const tz = td.zone;
  // Requested times are wall-clock HH:MM on the shift day; "+1" marks an end after midnight.
  const hours = (a: string | null, b: string | null) => (a && b ? `${td.clock(a)}–${td.clock(b)}${b <= a ? ' +1' : ''}` : `${a || ''}–${b || ''}`);
  const blur = !!access?.settings.blurScreenshots;

  const load = useCallback(async () => {
    if (!token) return;
    try {
      const d = await apiFetch<Data>('/api/requests?status=all', { token, expect: 'json' });
      // Data export/erasure requests belong to Privacy & compliance, not Timesheets.
      setData({ ...d, rows: (d.rows || []).filter((r) => r.kind in KIND) });
      setError('');
    } catch (e: any) { setError(e?.message || 'Couldn’t load timesheets'); }
  }, [token]);
  useEffect(() => { void load(); }, [load]);

  // People for "Add time" (tracked staff only).
  useEffect(() => {
    if (!token || !data?.canAdd) return;
    apiFetch<any>('/api/schedule?view=today', { token, expect: 'json' })
      .then((d) => setPeople((d.people || []).map((p: any) => ({ id: p.id, name: p.name }))))
      .catch(() => {
        apiFetch<any>('/api/users', { token, expect: 'json' })
          .then((d) => setPeople((Array.isArray(d) ? d : d.users || []).filter((u: any) => ['employee', 'hr', 'qa_manager', 'qa_lead', 'qa'].includes(u.role)).map((u: any) => ({ id: String(u.id), name: u.name || u.full_name }))))
          .catch(() => {});
      });
  }, [token, data?.canAdd]);

  const when = (iso: string) => td.dateTime(iso, tz);
  const dayText = (d: string | null) => (d ? td.day(d, { weekday: true, short: true }) : '');

  const decide = (r: Row, status: 'approved' | 'denied') => {
    const first = r.employee_name.split(' ')[0];
    const effect =
      r.kind === 'screenshot_delete' ? 'The screenshot is deleted for good, including the stored image. Tracked time is kept.'
      : r.kind === 'timesheet_correction' ? `${first}’s time for ${dayText(r.work_date)} is adjusted to ${hours(r.requested_start, r.requested_end)}. Reports and Timesheets use the adjusted time; the tracked activity isn’t changed.`
      : r.kind === 'manual_time' ? `${r.minutes} minutes are added to ${first}’s time for ${dayText(r.work_date)}.`
      : r.kind === 'leave' ? `${dayText(r.work_date)} becomes leave on the schedule.`
      : r.kind === 'shift_swap' ? `${first} and ${r.swap_with_name || 'their colleague'} swap shifts on ${dayText(r.work_date)}.`
      : '';
    modal({
      title: `${status === 'approved' ? 'Approve' : 'Reject'} ${KIND[r.kind].toLowerCase()} · ${r.employee_name}`,
      body: (
        <>
          {status === 'approved' && effect && <p className="sub" style={{ margin: 0 }}>{effect}</p>}
          <div className="fld"><label htmlFor="ts-n">{status === 'denied' ? 'Reason (shared with the employee)' : `Note to ${first} (optional)`}</label>
            <textarea id="ts-n" className="in" name="note" rows={3} style={{ height: 'auto', padding: 10 }} /></div>
          <div className="note">They get your decision in Messages and in the desktop app.</div>
        </>
      ),
      ok: status === 'approved' ? 'Approve' : 'Reject',
      danger: status === 'denied' || r.kind === 'screenshot_delete',
      onOk: async (v) => {
        if (status === 'denied' && !String(v.note || '').trim()) { toast('Add a reason', 'warn'); return false; }
        setBusy(r.id);
        try {
          await apiFetch('/api/requests', { token: token || undefined, method: 'PATCH', expect: 'json', body: JSON.stringify({ id: r.id, status, note: v.note || '' }) });
          toast(status === 'approved' ? 'Approved' : 'Rejected', status === 'approved' ? undefined : 'warn');
          await load();
          void refresh();
        } catch (e: any) { toast(e?.message || 'Couldn’t save the decision', 'warn'); return false; }
        finally { setBusy(null); }
      },
    });
  };

  const addTime = () => modal({
    title: 'Add manual time',
    body: (
      <>
        <div className="fld"><label htmlFor="at-p">Person</label>
          <select id="at-p" className="in" name="who">{people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></div>
        <div className="grid" style={{ gridTemplateColumns: '1fr 1fr', gap: 10 }}>
          <div className="fld"><label htmlFor="at-d">Shift date</label><input id="at-d" className="in" type="date" name="day" /></div>
          <div className="fld"><label htmlFor="at-m">Minutes</label><input id="at-m" className="in" type="number" name="mins" defaultValue={30} min={1} max={1440} /></div>
        </div>
        <div className="fld"><label htmlFor="at-r">Reason</label><input id="at-r" className="in" name="reason" placeholder="e.g. Offline client meeting" /></div>
        <div className="note">Someone else approves it before it counts.</div>
      </>
    ),
    ok: 'Add for approval',
    onOk: async (v) => {
      if (!v.reason) { toast('Add a reason', 'warn'); return false; }
      try {
        await apiFetch('/api/requests', { token: token || undefined, method: 'POST', expect: 'json', body: JSON.stringify({ employeeId: v.who, workDate: v.day, minutes: Number(v.mins), reason: v.reason }) });
        toast('Manual time added for approval');
        await load();
        void refresh();
      } catch (e: any) { toast(e?.message || 'Couldn’t add the time', 'warn'); return false; }
    },
  });

  const exportCsv = () => {
    const rows = (data?.rows || []).map((r) => [
      r.employee_name, r.employee_email, KIND[r.kind], r.work_date || '',
      r.kind === 'timesheet_correction' ? `${r.requested_start}–${r.requested_end}` : r.kind === 'manual_time' ? `${r.minutes} min` : r.kind === 'shift_swap' ? `with ${r.swap_with_name || ''}` : r.subject || '',
      r.adjust_minutes ?? '', r.reason, STATUS_PILL[r.status]?.[1] || r.status, r.decided_by_name || '', r.decision_note || '',
      (r.history || []).map((h) => `${h.t} ${when(h.at)}`).join(' | '),
    ]);
    downloadText('timesheet-requests.csv', toCsv([['Person', 'Email', 'Type', 'Shift date', 'Detail', 'Adjustment (min)', 'Reason', 'Status', 'Decided by', 'Note', 'History', 'Time zone'], ...rows.map((r) => [...r, tz])]), 'text/csv');
  };

  if (!data && !error) return <div className="empty">Loading timesheets…</div>;
  const rows = (data?.rows || []).filter((r) => inTab(r, tab));
  const count = (t: Tab) => (data?.rows || []).filter((r) => inTab(r, t)).length;

  return (
    <>
      <PageHead sub="Manual time, corrections and disputes · every change keeps a history" title="Timesheets"
        right={<>
          <button type="button" className="btn" onClick={exportCsv}><Icon name="download" size={14} />Export</button>
          {data?.canAdd && <button type="button" className="btn p" onClick={addTime} disabled={!people.length}><Icon name="plus" size={14} color="#0C0F14" />Add time</button>}
        </>} />
      {data && !data.migrated && (
        <div className="card row" style={{ gap: 12, padding: '12px 16px' }}>
          <span className="pill a">Migration needed</span>
          <span className="sub" style={{ flex: 1 }}>Run <span className="mono">migrations/20261204_employee_requests.sql</span> and <span className="mono">20261205_workforce.sql</span> on the database.</span>
        </div>
      )}
      <Chips options={TABS.map((t) => [t, count(t)] as const)} value={tab} onChange={setTab} />
      {error ? <div className="empty card">{error}</div> : (
        <section className="card">
          <div className="list">
            {rows.length ? rows.map((r) => {
              const [tone, label] = STATUS_PILL[r.status] || ['n', r.status];
              const deleteBlocked = r.kind === 'screenshot_delete' && !data?.canDeleteShots;
              const ownAdd = r.kind === 'manual_time' && r.created_by === user?.id;
              const mins = r.kind === 'manual_time' ? r.minutes : r.kind === 'timesheet_correction' && r.requested_start && r.requested_end ? spanMin(r.requested_start, r.requested_end) : null;
              return (
                <div key={r.id} className="li" style={{ alignItems: 'flex-start', flexWrap: 'wrap', gap: 14 }}>
                  <div style={{ width: 200, flex: 'none' }}><Who name={r.employee_name} detail={when(r.created_at)} /></div>
                  <div style={{ flex: '1 1 260px', display: 'flex', flexDirection: 'column', gap: 5 }}>
                    <div className="row" style={{ gap: 8 }}>
                      <b style={{ fontWeight: 600 }}>{KIND[r.kind]}</b>
                      {r.work_date && <span className="sub">· {dayText(r.work_date)}</span>}
                      {tab === 'History' && <span className={`pill ${tone}`}>{label}</span>}
                    </div>
                    {r.kind === 'timesheet_correction' && <span className="mono" style={{ fontSize: 12.5 }}>Actual time {hours(r.requested_start, r.requested_end)}{mins ? ` · ${mins} min` : ''}{r.adjust_minutes != null ? ` · ${signed(r.adjust_minutes)} applied` : ''}</span>}
                    {r.kind === 'manual_time' && <span className="mono" style={{ fontSize: 12.5 }}>{r.minutes} min · added by {r.created_by_name || 'a manager'}</span>}
                    {r.kind === 'shift_swap' && <span>Swap with <b style={{ fontWeight: 500 }}>{r.swap_with_name || 'a colleague'}</b></span>}
                    {r.kind === 'score_dispute' && <span>{r.subject}</span>}
                    {r.kind === 'screenshot_delete' && (
                      <div className="row" style={{ gap: 10, flexWrap: 'nowrap' }}>
                        {r.screenshot_thumb ? <img src={r.screenshot_thumb} alt="" style={{ width: 120, height: 68, objectFit: 'cover', borderRadius: 8, filter: blur ? 'blur(3px)' : 'none' }} />
                          : <span className="note">{r.screenshot_id ? 'Preview hidden for your role' : 'Screenshot already deleted'}</span>}
                        <span className="sub">Captured {r.screenshot_captured_at ? when(r.screenshot_captured_at) : ''}{r.screenshot_app ? ` · ${r.screenshot_app}` : ''}. Deleting a screenshot never deletes tracked time.</span>
                      </div>
                    )}
                    {r.reason && <span className="sub" style={{ color: 'var(--ink2)' }}>“{r.reason}”</span>}
                    {(r.history || []).length > 0 && <span className="note">{(r.history || []).map((h) => `${h.t} · ${when(h.at)}`).join(' → ')}</span>}
                    {r.status !== 'pending' && r.decided_at && !(r.history || []).length && (
                      <span className="note">{r.status === 'cancelled' ? 'Withdrawn' : `${label} by ${r.decided_by_name || 'someone'}`} · {when(r.decided_at)}{r.decision_note ? ` · “${r.decision_note}”` : ''}</span>
                    )}
                    {r.status !== 'pending' && r.decision_note && (r.history || []).length > 0 && <span className="note">“{r.decision_note}”</span>}
                  </div>
                  {r.status === 'pending' && data?.canDecide && r.employee_id !== user?.id && (
                    <div className="row" style={{ gap: 6 }}>
                      <button type="button" className="btn sm p" disabled={busy === r.id || deleteBlocked || ownAdd}
                        title={deleteBlocked ? 'Needs the “delete screenshots” permission' : ownAdd ? 'Someone else must approve time you added' : undefined}
                        onClick={() => decide(r, 'approved')}>
                        {r.kind === 'screenshot_delete' ? 'Delete screenshot' : r.kind === 'score_dispute' ? 'Accept' : 'Approve'}
                      </button>
                      <button type="button" className="btn sm" disabled={busy === r.id} onClick={() => decide(r, 'denied')}>
                        {r.kind === 'screenshot_delete' ? 'Keep' : r.kind === 'score_dispute' ? 'Keep as is' : 'Reject'}
                      </button>
                    </div>
                  )}
                </div>
              );
            }) : <div className="empty">{
              tab === 'Pending' ? 'Nothing waiting. Corrections from employees land here.'
              : tab === 'Leave & swaps' ? 'No leave or swap requests waiting.'
              : tab === 'Disputes' ? 'No disputes. Employees can dispute a score or flag from their portal.'
              : tab === 'Screenshot deletions' ? 'No deletion requests.'
              : 'No decisions in the last 90 days.'
            }</div>}
          </div>
        </section>
      )}
    </>
  );
}
