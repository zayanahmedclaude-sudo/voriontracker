'use client';

// Timeline (prototype pTimeline). The Pulse "shift story" becomes a plain
// summary with key moments; the AI version comes in the AI phase. Alert
// settings, scheduled exports, schedules and the activity log from the
// previous timeline are kept and reachable from this page.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore } from '@/store/auth';
import { activityMinutes, hourlyHeatmap, type ActivitySegment } from '@/lib/timeline-view';
import { addDays, workspaceTimeZone, SHIFT_END, SHIFT_START, currentShiftDate, getTimelineWindowForDate, windowHourLabels, windowMinutes } from '@/lib/shifts';
import { shiftLabel } from '@/lib/useAccess';
import { useTimeDisplay } from '@/lib/useTimeDisplay';
import { localDate, zoneShort } from '@/lib/format';
import { defaultPreferences, type TimelinePreferences } from '@/lib/timeline-policy';
import type { AuditEvent } from '@/lib/timeline-audit';
import { isAgentTrackedRole, normalizeRole } from '@/lib/roles';
import { Chips, Icon, Seg, hm, initials, useUI } from '@/components/ui';
import { StatusPill, firstName, useTeamDialogs } from '@/components/team';
import { normalizeStatus, type Status } from '@/lib/useTeam';
import { TimelineSettings, ExportSchedule, EmployeeSchedule, EmployeeLocation } from './timeline-settings';

const HC: Record<string, string> = { work: 'var(--lime)', idle: 'var(--amber)', break: '#9B87F5', offline: 'var(--line2)' };
type Gran = 'Hourly' | 'Daily' | 'Weekly';
type Filter = 'All' | 'Idle' | 'Offline';

type Log = { type: string; label: string; startAt: string; endAt: string; durationMinutes: number; app?: string | null; activityPct?: number | null };
type Row = {
  id: string; name: string; department?: string | null; current_status: Status; total_seconds: number;
  avg_activity_pct: number | null; segments: ActivitySegment[]; logs: Log[]; audit: AuditEvent[];
  days: Array<{ date: string; work: number; idle: number; brk: number }>;
};

const clockAt = (minute: number) => {
  const total = (16 * 60 + Math.round(minute)) % (24 * 60);
  const h = Math.floor(total / 60), m = total % 60;
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
};

function moments(r: Row): Array<[string, string]> {
  const segs = [...r.segments].sort((a, b) => a.startMinute - b.startMinute);
  const out: Array<[string, string]> = [];
  const work = segs.find((s) => s.type === 'work');
  if (work) out.push([clockAt(work.startMinute), 'Started work']);
  const brk = segs.find((s) => s.type === 'break');
  if (brk) out.push([clockAt(brk.startMinute), `Break, ${Math.round(brk.endMinute - brk.startMinute)} min`]);
  // Idle evidence that overlaps a break counts as break time, not idle.
  const breaks = segs.filter((s) => s.type === 'break');
  const idle = segs.find((s) => s.type === 'idle' && s.endMinute - s.startMinute >= 10
    && !breaks.some((b) => b.startMinute < s.endMinute && b.endMinute > s.startMinute));
  if (idle) out.push([clockAt(idle.startMinute), `Idle stretch, ${Math.round(idle.endMinute - idle.startMinute)} min`]);
  if ((r.current_status === 'offline' || r.current_status === 'checked_out') && segs.length) {
    out.push([clockAt(Math.max(...segs.map((s) => s.endMinute))), r.current_status === 'checked_out' ? 'Checked out' : 'Went offline']);
  }
  if (!out.length) out.push(['—', 'No activity recorded']);
  return out;
}

export default function TimelinePage() {
  const { token } = useAuthStore();
  const td = useTimeDisplay();
  const dayLabel = (d: string) => td.day(d, { weekday: true, short: true });
  const router = useRouter();
  const params = useSearchParams();
  const { modal, closeModal, toast } = useUI();
  const { message, canMessage } = useTeamDialogs();

  const [today] = useState(() => currentShiftDate());
  const [date, setDate] = useState(today);
  // Hour cells follow the workspace report day (Settings → General), in the workspace zone.
  const HOURS = windowHourLabels(date, td.prefs.clock24h);
  const [gran, setGran] = useState<Gran>('Hourly');
  const [filter, setFilter] = useState<Filter>('All');
  const [q, setQ] = useState('');
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  const [selId, setSelId] = useState(params.get('employee') || '');
  const [busy, setBusy] = useState(false);
  const [config, setConfig] = useState<any>({ configs: [], locations: [], notifications: [], exports: [], smtpConfigured: false, canEditSchedule: false });
  const [prefs, setPrefs] = useState<TimelinePreferences>(defaultPreferences);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [exportsOpen, setExportsOpen] = useState(false);
  const [showSchedule, setShowSchedule] = useState(false);
  const loadedRange = useRef('');

  const start = gran === 'Hourly' ? date : gran === 'Daily' ? addDays(date, -6) : addDays(date, -27);

  // Refresh every 30 seconds.
  useEffect(() => { const t = setInterval(() => setTick((n) => n + 1), 30_000); return () => clearInterval(t); }, []);

  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    const key = `${start}:${date}`;
    if (loadedRange.current !== key) setLoading(true);
    loadedRange.current = key;
    const url = start === date ? `/api/reports?date=${date}` : `/api/reports?type=range&start_date=${start}&end_date=${date}`;
    apiFetch<any>(url, { token, expect: 'json', signal: controller.signal }).then((result) => {
      if (controller.signal.aborted) return;
      const days: any[] = start === date ? [{ ...result, date }] : result.days || [];
      const merged = new Map<string, Row>();
      for (const day of days) {
        for (const r of day.rows || []) {
          if (r.role && !isAgentTrackedRole(normalizeRole(r.role))) continue;
          const logs: Log[] = r.logs || [];
          const segments: ActivitySegment[] = [...(r.segments || [])];
          if (!segments.some((s) => s.type === 'idle')) {
            segments.push(...logs.filter((l: any) => l.type === 'app' && l.activityPct === 0).map((l: any) => ({ type: 'idle' as const, startMinute: l.startMinute, endMinute: l.endMinute })));
          }
          const t = activityMinutes(segments);
          const prev = merged.get(String(r.id));
          const dayEntry = { date: day.date, work: t.work, idle: t.idle, brk: t.break };
          merged.set(String(r.id), {
            id: String(r.id),
            name: r.name || r.employee_name || 'Unknown',
            department: r.department_name || r.department || prev?.department || null,
            current_status: normalizeStatus(r.current_status),
            total_seconds: (prev?.total_seconds || 0) + (Number(r.total_seconds) || 0),
            avg_activity_pct: r.avg_activity_pct == null ? prev?.avg_activity_pct ?? null : Number(r.avg_activity_pct),
            segments: start === date ? segments : prev?.segments || [],
            logs: [...(prev?.logs || []), ...logs],
            audit: [...(prev?.audit || []), ...(r.audit || [])],
            days: [...(prev?.days || []), dayEntry],
          });
        }
      }
      setRows([...merged.values()]);
      setError('');
      setLoading(false);
    }).catch((e) => {
      if (controller.signal.aborted) return;
      setError(e.message || 'Unable to load the timeline');
      setLoading(false);
    });
    return () => controller.abort();
  }, [token, date, start, tick]);

  const refreshConfig = useCallback(async () => {
    if (!token) return;
    const value = await apiFetch<any>('/api/timeline', { token, expect: 'json' });
    setConfig(value);
    setPrefs(value.preferences);
  }, [token]);
  useEffect(() => { void refreshConfig().catch(() => undefined); }, [refreshConfig]);
  const mutate = (body: unknown) => apiFetch<any>('/api/timeline', { token: token || undefined, method: 'POST', body: JSON.stringify(body), expect: 'json' });

  const isOffline = (r: Row) => r.current_status === 'offline' || r.current_status === 'checked_out';
  const counts = { All: rows.length, Idle: rows.filter((r) => r.current_status === 'idle').length, Offline: rows.filter(isOffline).length };
  const list = rows
    .filter((r) => filter === 'All' || (filter === 'Idle' ? r.current_status === 'idle' : isOffline(r)))
    .filter((r) => !q || r.name.toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) => b.total_seconds - a.total_seconds);
  const sel = rows.find((r) => r.id === selId) || list[0];

  const win = getTimelineWindowForDate(date);
  const nowMin = (Date.now() - win.start.getTime()) / 60000;
  const nowHour = date === today && nowMin >= 0 && nowMin <= windowMinutes() ? Math.min(HOURS.length - 1, Math.floor(nowMin / 60)) : -1;

  // Columns for Daily (7 days) and Weekly (4 weeks).
  const columns = useMemo(() => {
    if (gran === 'Daily') return Array.from({ length: 7 }, (_, i) => addDays(start, i));
    if (gran === 'Weekly') return Array.from({ length: 4 }, (_, i) => addDays(start, i * 7));
    return [];
  }, [gran, start]);
  const colLabel = (d: string) => gran === 'Daily' ? dayLabel(d).split(' ')[0] : `Wk ${dayLabel(d).split(' ').slice(1).join(' ')}`;
  const cellsFor = (r: Row) => {
    if (gran === 'Hourly') {
      const map = hourlyHeatmap(r.segments);
      return map.map((t, k) => ({ key: k, color: nowHour >= 0 && k > nowHour ? 'transparent' : HC[t], future: nowHour >= 0 && k > nowHour, title: `${HOURS[k]}: ${t}` }));
    }
    return columns.map((c) => {
      const span = gran === 'Daily' ? [c] : Array.from({ length: 7 }, (_, i) => addDays(c, i));
      const d = r.days.filter((x) => span.includes(x.date));
      const work = d.reduce((a, x) => a + x.work, 0);
      const target = 540 * span.length;
      const future = c > date;
      return {
        key: c, future,
        color: future ? 'transparent' : work > 0 ? `color-mix(in srgb, var(--lime) ${Math.max(25, Math.min(100, Math.round((work / target) * 100)))}%, var(--s3))` : HC.offline,
        title: `${dayLabel(c)}: ${hm(work)} worked`,
      };
    });
  };

  const exportCsv = async () => {
    if (!token || busy) return;
    setBusy(true);
    try {
      const ids = list.map((r) => r.id);
      if (!ids.length) throw new Error('No one to export');
      const response = await apiFetch<Response>(`/api/timeline/export?${new URLSearchParams({ start, end: date, format: 'csv', ids: ids.join(',') })}`, { token, expect: 'response' });
      if (!response.ok) throw new Error('Export failed');
      const url = URL.createObjectURL(await response.blob());
      const a = document.createElement('a');
      a.href = url; a.download = `timeline-${start}-${date}.csv`; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast('Exported timeline CSV');
    } catch (e: any) {
      toast(e.message || 'Export failed', 'warn');
    } finally { setBusy(false); }
  };

  const openLog = (r: Row) => {
    const events = [...r.audit].sort((a, b) => a.at.localeCompare(b.at));
    modal({
      title: `Activity log · ${r.name}`,
      body: events.length ? (
        <div className="list" style={{ margin: '0 -20px' }}>
          {events.map((e) => (
            <div className="li" key={e.id} style={{ alignItems: 'flex-start' }}>
              <span className="mono note" style={{ width: 78, flex: 'none' }}>{td.time(e.at)}{localDate(e.at, td.zone) > date ? ' +1' : ''}</span>
              <span style={{ flex: 1 }}>
                <span style={{ fontWeight: 500 }}>{e.label}</span>{e.flagged && <span className="pill r" style={{ marginLeft: 8 }}>Flagged</span>}
                {e.detail && <span className="note" style={{ display: 'block' }}>{e.detail}</span>}
              </span>
            </div>
          ))}
        </div>
      ) : <div className="empty">No recorded events for this period.</div>,
      foot: <button type="button" className="btn p" onClick={closeModal}>Close</button>,
    });
  };

  const totals = sel ? activityMinutes(sel.segments) : null;
  const sub = gran === 'Hourly'
    ? `${dayLabel(date)} · ${shiftLabel(SHIFT_START, SHIFT_END, workspaceTimeZone(), td.prefs.clock24h)} · log times in ${zoneShort(td.zone)} · refreshes every 30s`
    : `${dayLabel(start)} – ${dayLabel(date)} · ${gran === 'Daily' ? 'last 7 days' : 'last 4 weeks'}`;

  return (
    <>
      <div className="ph">
        <div><div className="sub">{sub}</div><h1>Timeline</h1></div>
        <div className="row">
          <button type="button" className="btn sm" aria-label="Previous day" onClick={() => setDate(addDays(date, -1))}>‹</button>
          <span className="sub mono">{dayLabel(date)}</span>
          <button type="button" className="btn sm" aria-label="Next day" disabled={date >= today} onClick={() => setDate(addDays(date, 1))}>›</button>
          <Seg options={['Hourly', 'Daily', 'Weekly'] as const} value={gran} onChange={setGran} label="Granularity" />
          <button type="button" className="btn" disabled={busy} onClick={() => void exportCsv()}><Icon name="download" size={14} />Export CSV</button>
        </div>
      </div>

      {sel && (
        <section className="card pad" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <div className="row" style={{ gap: 12 }}>
              <span className="av" style={{ width: 40, height: 40 }}>{initials(sel.name)}</span>
              <div>
                <div className="disp" style={{ fontSize: 18, fontWeight: 600 }}>{sel.name}</div>
                <div className="sub">
                  {[sel.department, `${hm(sel.total_seconds / 60)} worked`, sel.avg_activity_pct == null ? null : `activity ${Math.round(sel.avg_activity_pct)}%`].filter(Boolean).join(' · ')}
                </div>
              </div>
            </div>
            <StatusPill status={sel.current_status} />
          </div>
          {gran === 'Hourly' && totals && (
            <>
              <p className="disp" style={{ margin: 0, fontSize: 18, lineHeight: 1.45, fontWeight: 500 }}>
                {totals.work + totals.idle + totals.break === 0
                  ? `${firstName(sel.name)} hasn’t recorded activity this shift.`
                  : `${firstName(sel.name)} worked ${hm(totals.work)}, was idle for ${hm(totals.idle)} and took ${hm(totals.break)} of breaks this shift.`}
              </p>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(170px,1fr))', gap: 8 }}>
                {moments(sel).map(([t, label]) => (
                  <div key={t + label} style={{ background: 'var(--bg)', border: '1px solid var(--line)', borderRadius: 10, padding: '10px 12px' }}>
                    <div className="mono" style={{ fontSize: 11.5, color: 'var(--lime)' }}>{t}</div>
                    <div style={{ fontSize: 13, marginTop: 3 }}>{label}</div>
                  </div>
                ))}
              </div>
            </>
          )}
          <div className="row">
            {canMessage && <button type="button" className="btn sm" onClick={() => message(sel)}><Icon name="msg" size={13} />Message {firstName(sel.name)}</button>}
            <button type="button" className="btn sm" onClick={() => router.push(`/screenshots?userId=${encodeURIComponent(sel.id)}`)}>View screenshots</button>
            <button type="button" className="btn sm" onClick={() => openLog(sel)}>Activity log</button>
            <button type="button" className="btn sm gh" aria-expanded={showSchedule} onClick={() => setShowSchedule((v) => !v)}>Schedule &amp; location</button>
          </div>
          {showSchedule && (
            <div className="grid" style={{ marginTop: 4 }}>
              <div className="card pad">
                <EmployeeSchedule key={sel.id} config={config.configs.find((c: any) => c.employee_id === sel.id)} canEdit={config.canEditSchedule}
                  onSave={async (value) => { await mutate({ action: 'schedule', employeeId: sel.id, ...value }); await refreshConfig(); toast('Schedule saved'); }} />
              </div>
              <div className="card pad">
                <EmployeeLocation location={config.locations.find((c: any) => c.employee_id === sel.id)} config={config.configs.find((c: any) => c.employee_id === sel.id)} />
              </div>
            </div>
          )}
        </section>
      )}

      <section className="card">
        <div className="hd">
          <div className="row">
            <Chips value={filter} onChange={setFilter} options={[['All', counts.All], ['Idle', counts.Idle], ['Offline', counts.Offline]] as const} />
          </div>
          <div className="row">
            <label htmlFor="tlsearch" className="sr">Search people</label>
            <input id="tlsearch" className="in" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search" style={{ width: 160, height: 34 }} />
            <div className="row note" style={{ gap: 10 }}>
              <span>■ <span style={{ color: 'var(--lime)' }}>work</span></span>
              <span>■ <span style={{ color: 'var(--amber)' }}>idle</span></span>
              <span>■ <span style={{ color: '#9B87F5' }}>break</span></span>
            </div>
            <button type="button" className="btn sm gh" onClick={() => setSettingsOpen(true)}>Alert settings</button>
            <button type="button" className="btn sm gh" onClick={() => setExportsOpen(true)}>Scheduled exports</button>
          </div>
        </div>
        <div className="scroll">
          <div style={{ minWidth: 660 }}>
            <div style={{ display: 'flex', alignItems: 'center', padding: '8px 18px' }} className="mono note">
              <div style={{ width: 170, flex: 'none' }} />
              <div className="heat">
                {(gran === 'Hourly' ? HOURS : columns.map(colLabel)).map((l, k) => (
                  <span key={l + k} style={{ flex: 1, textAlign: 'center', fontSize: 10.5, color: gran === 'Hourly' && k === nowHour ? 'var(--lime)' : 'var(--mute)' }}>{l}</span>
                ))}
              </div>
              <div style={{ width: 130, flex: 'none' }} />
            </div>
            {loading ? <div className="empty">Loading activity…</div> : error ? <div className="empty">{error}</div> : list.length ? list.map((r) => (
              <button key={r.id} type="button" className={`selbtn ${sel?.id === r.id ? 'on' : ''}`} onClick={() => setSelId(r.id)} style={{ borderTop: '1px solid var(--line-soft)' }}>
                <div style={{ width: 158, flex: 'none' }}>
                  <div style={{ fontSize: 13, fontWeight: 500 }}>{r.name}</div>
                  <div className="mono note">{hm(r.total_seconds / 60)}</div>
                </div>
                <div className="heat">
                  {cellsFor(r).map((c) => (
                    <i key={c.key} title={c.title} style={{ background: c.color, ...(c.future ? { border: '1px dashed var(--line2)' } : {}) }} />
                  ))}
                </div>
                <div style={{ width: 130, flex: 'none', textAlign: 'right' }}><StatusPill status={r.current_status} /></div>
              </button>
            )) : <div className="empty">No one matches.</div>}
          </div>
        </div>
      </section>

      <TimelineSettings open={settingsOpen} onClose={() => setSettingsOpen(false)} value={prefs} smtp={config.smtpConfigured}
        onSave={async (value) => { await mutate({ action: 'preferences', preferences: value }); setPrefs(value); toast('Alert settings saved'); }} />
      <ExportSchedule open={exportsOpen} onClose={() => setExportsOpen(false)} jobs={config.exports}
        onSave={async (value) => { await mutate({ action: 'export_schedule', ...value }); await refreshConfig(); toast('Export scheduled'); }}
        onDelete={async (id) => { await mutate({ action: 'delete_export', id }); await refreshConfig(); }} />
    </>
  );
}
