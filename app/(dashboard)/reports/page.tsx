'use client';

// Reports (prototype pReports). The Pulse-written summary and chart-from-a-
// question become a plain summary and a chart picker; AI comes later.
// Scheduled reports use the existing recurring timeline exports.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore } from '@/store/auth';
import { Icon, Seg, downloadText, hm, toCsv, useUI } from '@/components/ui';
import { useTimeDisplay } from '@/lib/useTimeDisplay';
import { fmtDay, zoneShort } from '@/lib/format';

type Period = 'Week' | 'Month';
type Insight = {
  summary?: { total_seconds?: number; active_users?: number; avg_activity_pct?: number; review_flags?: number };
  employees?: any[]; apps?: any[]; days?: any[]; months?: any[];
};
type Chart = { title: string; sub: string; unit: string; color: string; rows: Array<[string, number]> };

const num = (v: unknown) => Number(v) || 0;
const hours = (secs: number) => Math.round((secs / 3600) * 10) / 10;

export default function ReportsPage() {
  const td = useTimeDisplay();
  const { token } = useAuthStore();
  const { modal, toast } = useUI();
  const [period, setPeriod] = useState<Period>('Week');
  const [data, setData] = useState<Record<Period, Insight | null>>({ Week: null, Month: null });
  const [error, setError] = useState('');
  const [chart, setChart] = useState(0);
  const [jobs, setJobs] = useState<any[]>([]);
  const [smtp, setSmtp] = useState(true);

  useEffect(() => {
    if (!token || data[period]) return;
    apiFetch<Insight>(`/api/reports?type=${period === 'Week' ? 'weekly' : 'monthly'}`, { token, expect: 'json' })
      .then((d) => { setData((s) => ({ ...s, [period]: d })); setError(''); })
      .catch((e) => setError(e?.message || 'Couldn’t load the report'));
  }, [token, period, data]);

  const loadJobs = useCallback(async () => {
    if (!token) return;
    try {
      const d = await apiFetch<any>('/api/timeline', { token, expect: 'json' });
      setJobs(Array.isArray(d?.exports) ? d.exports : []);
      setSmtp(!!d?.smtpConfigured);
    } catch { /* list stays empty */ }
  }, [token]);
  useEffect(() => { void loadJobs(); }, [loadJobs]);

  const d = data[period];
  const s = d?.summary || {};
  const employees = useMemo(() => (d?.employees || []).map((e: any) => ({
    name: e.name || e.employee_name || 'Unknown', secs: num(e.total_seconds), act: e.avg_activity_pct == null ? null : num(e.avg_activity_pct),
    days: num(e.days_worked), status: e.review_status || '',
  })), [d]);
  const buckets = useMemo(() => (period === 'Week' ? d?.days : d?.months) || [], [d, period]);
  const screenshots = buckets.reduce((a: number, b: any) => a + num(b.screenshots), 0);

  const charts: Chart[] = useMemo(() => {
    const label = (b: any) => {
      const v = String(b.day || b.month || '').slice(0, 10);
      return period === 'Week'
        ? fmtDay(v, {}, { short: true }).split(' ')[0]
        : fmtDay(v, {}, { short: true, weekday: false }).split(' ')[1];
    };
    return [
      { title: period === 'Week' ? 'Hours per day' : 'Hours per month', sub: 'Tracked hours across everyone', unit: 'h', color: 'var(--lime)', rows: buckets.map((b: any) => [label(b), hours(num(b.total_seconds))] as [string, number]) },
      { title: 'Top apps', sub: 'Estimated hours in each app', unit: 'h', color: 'var(--blue)', rows: (d?.apps || []).slice(0, 8).map((a: any) => [String(a.app || 'Unknown').slice(0, 14), hours(num(a.estimated_seconds))] as [string, number]) },
      { title: 'Top performers', sub: 'Average activity %', unit: '%', color: 'var(--lime)', rows: [...employees].filter((e) => e.act != null && e.secs > 0).sort((a, b) => (b.act || 0) - (a.act || 0)).slice(0, 8).map((e) => [e.name.split(' ')[0], Math.round(e.act || 0)] as [string, number]) },
      { title: 'Most hours', sub: 'Hours logged per person', unit: 'h', color: 'var(--amber)', rows: [...employees].sort((a, b) => b.secs - a.secs).slice(0, 8).map((e) => [e.name.split(' ')[0], hours(e.secs)] as [string, number]) },
    ];
  }, [buckets, d, employees, period]);
  const c = charts[chart];
  const max = Math.max(1, ...c.rows.map((r) => r[1]));
  const busiest = [...buckets].sort((a: any, b: any) => num(b.total_seconds) - num(a.total_seconds))[0];

  // Pin to Briefing: saves a snapshot of the chart as it is now (Home → Pinned by you).
  const pinChart = async () => {
    if (!token || !c.rows.length) return;
    const day = (b: any) => String(b?.day || b?.month || '').slice(0, 10);
    const first = day(buckets[0]), last = day(buckets[buckets.length - 1]);
    const span = first && last ? (period === 'Week'
      ? `${fmtDay(first, {}, { short: true, weekday: false })} – ${fmtDay(last, {}, { short: true, weekday: false })}`
      : `${fmtDay(first, {}, { short: true, weekday: false }).split(' ')[1]} – ${fmtDay(last, {}, { short: true, weekday: false }).split(' ')[1]}`) : '';
    const range = [period === 'Week' ? 'This week' : 'Last months', span].filter(Boolean).join(' · ');
    const report = [period === 'Week' ? 'hours_per_day' : 'hours_per_month', 'top_apps', 'top_performers', 'most_hours'][chart] || 'chart';
    try {
      await apiFetch('/api/briefing-pins', {
        token, method: 'POST', expect: 'json',
        body: JSON.stringify({ title: `${c.title} · ${range}`, chart: { report, params: { period: period === 'Week' ? 'weekly' : 'monthly' }, unit: c.unit, rows: c.rows, range } }),
      });
      toast('Pinned to your Briefing');
    } catch (e: any) { toast(e?.message || 'Couldn’t pin the chart', 'warn'); }
  };

  const exportReport = () => {
    downloadText(`report-${period.toLowerCase()}.csv`, toCsv([
      ['Person', 'Hours', 'Avg activity %', 'Days worked', 'Review status'],
      ...employees.map((e) => [e.name, hours(e.secs), e.act == null ? '' : Math.round(e.act), e.days, e.status]),
    ]));
    toast('Report exported');
  };

  const schedule = () => modal({
    title: 'Schedule a report',
    body: (
      <>
        <div className="fld"><label htmlFor="sc-freq">How often</label>
          <select id="sc-freq" className="in" name="frequency" defaultValue="weekly"><option value="daily">Every day</option><option value="weekly">Every week</option><option value="monthly">Every month</option></select></div>
        <div className="fld"><label htmlFor="sc-fmt">Format</label>
          <select id="sc-fmt" className="in" name="format" defaultValue="pdf"><option value="pdf">PDF summary</option><option value="csv">CSV</option></select></div>
        <div className="fld"><label htmlFor="sc-to">Send to</label><input id="sc-to" className="in" name="recipient" type="email" placeholder="name@company.com" /></div>
        {!smtp && <div className="note" style={{ color: 'var(--amber)' }}>Email isn’t set up on this server yet, so schedules can’t be saved.</div>}
      </>
    ),
    ok: 'Save schedule',
    onOk: async (v) => {
      if (!token) return false;
      try {
        await apiFetch('/api/timeline', { token, method: 'POST', body: JSON.stringify({ action: 'export_schedule', frequency: v.frequency, format: v.format, recipient: v.recipient }), expect: 'json' });
        toast(`Scheduled ${v.frequency} report to ${v.recipient}`);
        await loadJobs();
      } catch (e: any) { toast(e?.message || 'Couldn’t save the schedule', 'warn'); return false; }
    },
  });

  const removeJob = async (id: string) => {
    if (!token) return;
    try {
      await apiFetch('/api/timeline', { token, method: 'POST', body: JSON.stringify({ action: 'delete_export', id }), expect: 'json' });
      setJobs((j) => j.filter((x) => x.id !== id));
      toast('Schedule removed');
    } catch (e: any) { toast(e?.message || 'Couldn’t remove it', 'warn'); }
  };

  return (
    <>
      <div className="ph">
        <div><div className="sub">{period === 'Week' ? 'This week' : 'Last months'} · all teams</div><h1>Reports</h1></div>
        <div className="row">
          <Seg options={['Week', 'Month'] as const} value={period} onChange={setPeriod} label="Period" />
          <button type="button" className="btn" onClick={schedule}>Schedule</button>
          <button type="button" className="btn p" disabled={!employees.length} onClick={exportReport}><Icon name="download" size={14} color="#0C0F14" />Export report</button>
        </div>
      </div>

      {error && <div className="card empty" style={{ color: 'var(--danger)' }}>{error}</div>}

      <section className="card pad">
        <p className="disp" style={{ margin: 0, fontSize: 18, lineHeight: 1.5, fontWeight: 500 }}>
          {!d ? 'Loading the report…' : (
            <>
              The team logged <span className="hl">{hm(num(s.total_seconds) / 60)}</span> {period === 'Week' ? 'this week' : 'in this period'} across{' '}
              <span className="hl">{num(s.active_users)} people</span>, with average activity of <span className="hl">{num(s.avg_activity_pct)}%</span>.
              {busiest && num(busiest.total_seconds) > 0 && <> The busiest {period === 'Week' ? 'day' : 'month'} was {charts[0].rows[buckets.indexOf(busiest)]?.[0]}.</>}
              {num(s.review_flags) > 0 && <> <span className="hw">{num(s.review_flags)} people</span> need a review.</>}
            </>
          )}
        </p>
      </section>

      <div className="kpis">
        <div className="kpi"><div className="l">Hours</div><div className="v">{d ? hours(num(s.total_seconds)) : '…'}</div></div>
        <div className="kpi"><div className="l">Avg. activity</div><div className="v">{d ? `${num(s.avg_activity_pct)}%` : '…'}</div></div>
        <div className="kpi"><div className="l">People tracked</div><div className="v">{d ? num(s.active_users) : '…'}</div></div>
        <div className="kpi"><div className="l">Screenshots</div><div className="v">{d ? screenshots.toLocaleString() : '…'}</div></div>
      </div>

      <section className="card pad" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <div className="row" style={{ gap: 6 }}>
          {charts.map((x, k) => (
            <button key={x.title} type="button" className={`chip ${k === chart ? 'on' : ''}`} aria-pressed={k === chart} onClick={() => setChart(k)}>{x.title}</button>
          ))}
        </div>
        <div className="row" style={{ justifyContent: 'space-between' }}><h2 style={{ fontSize: 17 }}>{c.title}</h2><span className="sub">{c.sub}</span></div>
        {c.rows.length ? (
          <>
            <div style={{ display: 'flex', alignItems: 'flex-end', gap: 12, height: 220, borderBottom: '1px solid var(--line)' }}>
              {c.rows.map(([l, v]) => (
                <div key={l} style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'flex-end', height: '100%', gap: 6 }}>
                  <span className="mono" style={{ fontSize: 11.5, color: 'var(--ink2)' }}>{v}{c.unit}</span>
                  <div style={{ width: '100%', maxWidth: 56, height: Math.max(4, Math.round((v / max) * 170)), background: c.color, borderRadius: '8px 8px 3px 3px' }} />
                </div>
              ))}
            </div>
            <div style={{ display: 'flex', gap: 12, marginTop: -8 }}>
              {c.rows.map(([l]) => <div key={l} style={{ flex: 1, textAlign: 'center', fontSize: 12, color: 'var(--ink2)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{l}</div>)}
            </div>
          </>
        ) : <div className="empty">{d ? 'No data for this chart yet.' : 'Loading…'}</div>}
        <div className="row">
          <button type="button" className="btn sm" disabled={!c.rows.length} onClick={() => void pinChart()}>Pin to Briefing</button>
          <button type="button" className="btn sm" disabled={!c.rows.length}
            onClick={() => downloadText(`${c.title.toLowerCase().replace(/[^a-z]+/g, '-')}.csv`, toCsv([['Label', 'Value'], ...c.rows.map(([l, v]) => [l, `${v}${c.unit}`])]))}>
            <Icon name="download" size={13} />Download CSV
          </button>
        </div>
      </section>

      <section className="card">
        <div className="hd"><h2>Scheduled reports</h2><button type="button" className="btn sm" onClick={schedule}><Icon name="plus" size={13} />New schedule</button></div>
        <div className="list">
          {jobs.length ? jobs.map((j) => (
            <div className="li" key={j.id}>
              <span style={{ flex: 1 }}>
                <b style={{ fontWeight: 500, textTransform: 'capitalize' }}>{j.frequency} report · {String(j.format).toUpperCase()}</b>
                <span className="note" style={{ display: 'block' }}>Next {td.dateTime(j.next_run)} {zoneShort(td.zone)} · to {j.recipient}{j.last_error ? ` · last delivery failed: ${j.last_error}` : ''}</span>
              </span>
              <button type="button" className="btn sm d" onClick={() => void removeJob(j.id)}>Remove</button>
            </div>
          )) : <div className="empty">No scheduled reports.</div>}
        </div>
      </section>
    </>
  );
}
