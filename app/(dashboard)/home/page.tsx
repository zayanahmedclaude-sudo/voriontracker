'use client';

// Briefing (prototype pHome). The Pulse-written headline and "people to
// watch" ranking become rule-based here; the AI versions come in the AI phase.

import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore, canMonitorAll, canViewFlags, type Role } from '@/store/auth';
import { Icon, Seg, hm, useUI, type Tone } from '@/components/ui';
import { windowHourLabels, workspaceTimeZone } from '@/lib/shifts';
import { useTimeDisplay } from '@/lib/useTimeDisplay';
import { fmtTime, zoneShort } from '@/lib/format';
import { useTeam, shiftMinuteNow, type TeamRow } from '@/lib/useTeam';
import { hourlyHeatmap } from '@/lib/timeline-view';
import { countOpenIncidents, type IncidentEvent, type IncidentStatusRow } from '@/lib/incidents';
import { useTeamDialogs, firstName } from '@/components/team';
import BriefingPins from '@/components/BriefingPins';

type Range = 'Shift' | 'Week' | 'Month';
type Insight = { summary?: { total_seconds?: number; active_users?: number; avg_activity_pct?: number } };

const greeting = (zone: string) => {
  const h = Number(fmtTime(new Date(), zone, { clock24h: true }).split(':')[0]);
  return h < 5 ? 'Good evening' : h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
};

export default function BriefingPage() {
  const { token, user } = useAuthStore();
  const role = user?.role as Role;
  const router = useRouter();
  const { modal, closeModal, toast } = useUI();
  const { rows, loading, error, date } = useTeam();
  const td = useTimeDisplay();
  // Hour cells follow the workspace report day (Settings → General), in the workspace zone.
  const HOURS = windowHourLabels(date, td.prefs.clock24h);
  const { nudge, message, person, canMessage } = useTeamDialogs();
  const [range, setRange] = useState<Range>('Shift');
  const [insight, setInsight] = useState<Record<'Week' | 'Month', Insight | null>>({ Week: null, Month: null });
  const [risks, setRisks] = useState<{ incidents: number; devices: number } | null>(null);
  const isAdmin = role === 'superadmin' || role === 'admin';

  const working = rows.filter((r) => r.current_status === 'working');
  const idle = rows.filter((r) => r.current_status === 'idle' || r.current_status === 'on_break');
  const tot = rows.length;
  const online = working.length + idle.length;
  const totalSecs = rows.reduce((a, r) => a + r.total_seconds, 0);
  const acts = rows.map((r) => r.avg_activity_pct).filter((v): v is number => v != null && Number.isFinite(v));
  const avgAct = acts.length ? Math.round(acts.reduce((a, v) => a + v, 0) / acts.length) : null;

  // Week / Month come from the insight reports.
  useEffect(() => {
    if (range === 'Shift' || insight[range] || !token) return;
    const type = range === 'Week' ? 'weekly' : 'monthly';
    apiFetch<Insight>(`/api/reports?type=${type}`, { token, expect: 'json' })
      .then((d) => setInsight((s) => ({ ...s, [range]: d })))
      .catch(() => toast(`Couldn’t load the ${range.toLowerCase()} summary`, 'warn'));
  }, [range, insight, token, toast]);

  // Open risks: open incidents (same grouping as the Incidents page) plus devices waiting for approval.
  useEffect(() => {
    if (!token || !canMonitorAll(role)) return;
    let live = true;
    Promise.all([
      Promise.all([
        apiFetch<IncidentEvent[]>('/api/security-events?limit=500', { token, expect: 'json' }),
        apiFetch<IncidentStatusRow[]>('/api/incidents', { token, expect: 'json' }).catch(() => []),
      ]).then(([ev, rows]) => countOpenIncidents(Array.isArray(ev) ? ev : [], Array.isArray(rows) ? rows : [])).catch(() => 0),
      isAdmin ? apiFetch<unknown[]>('/api/devices/pending', { token, expect: 'json' }).then((d) => (Array.isArray(d) ? d.length : 0)).catch(() => 0) : Promise.resolve(0),
    ]).then(([incidents, devices]) => { if (live) setRisks({ incidents, devices }); });
    return () => { live = false; };
  }, [token, role, date, isAdmin]);

  const kpi = useMemo(() => {
    if (range === 'Shift') {
      return { online: `${online}/${tot}`, onlineLabel: 'online now', hours: hm(totalSecs / 60), act: avgAct };
    }
    const s = insight[range]?.summary;
    if (!s) return { online: '…', onlineLabel: range === 'Week' ? 'active this week' : 'active this month', hours: '…', act: null };
    return {
      online: `${s.active_users ?? 0}/${tot || s.active_users || 0}`,
      onlineLabel: range === 'Week' ? 'active this week' : 'active this month',
      hours: hm((Number(s.total_seconds) || 0) / 60),
      act: s.avg_activity_pct == null ? null : Math.round(Number(s.avg_activity_pct)),
    };
  }, [range, insight, online, tot, totalSecs, avgAct]);

  // Shift pulse: how many people spent most of each hour working or idle.
  const nowHour = Math.min(HOURS.length - 1, Math.floor(shiftMinuteNow() / 60));
  const pulse = useMemo(() => {
    const counts = HOURS.map(() => ({ w: 0, i: 0 }));
    for (const r of rows) {
      const map = hourlyHeatmap(r.segments);
      map.forEach((t, k) => { if (t === 'work') counts[k].w++; else if (t === 'idle' || t === 'break') counts[k].i++; });
    }
    return counts;
  }, [rows]);
  const peak = Math.max(1, ...pulse.map((c) => c.w + c.i));

  // People to watch: simple, explainable rules.
  const watch = useMemo(() => {
    const out: Array<{ p: TeamRow; why: string; tone: Tone; label: string; run: () => void }> = [];
    for (const p of rows.filter((r) => r.current_status === 'idle').slice(0, 2)) {
      out.push({ p, why: p.current_app ? `Idle · ${p.current_app}` : 'Idle now', tone: 'a', label: 'Nudge', run: () => nudge(p) });
    }
    const backlog = rows.filter((r) => (r.current_status === 'offline' || r.current_status === 'checked_out') && Number(r.pending_screenshots) > 0);
    for (const p of backlog.slice(0, 1)) {
      out.push({ p, why: `${p.pending_screenshots} screenshots not synced`, tone: 'r', label: 'Message', run: () => message(p) });
    }
    const low = rows.filter((r) => r.current_status === 'working' && r.avg_activity_pct != null && r.avg_activity_pct < 40 && r.total_seconds > 1800);
    for (const p of low.slice(0, 1)) {
      out.push({ p, why: `Low activity ${Math.round(p.avg_activity_pct!)}%`, tone: 'a', label: 'Check in', run: () => nudge(p) });
    }
    const top = [...rows].filter((r) => r.total_seconds > 0).sort((a, b) => b.total_seconds - a.total_seconds)[0];
    if (top) {
      out.push({
        p: top, why: `Most hours today · ${hm(top.total_seconds / 60)}`, tone: 'l', label: 'Send kudos',
        run: () => message(top, `Great work today, ${firstName(top.name)}! Thanks for the focus.`, `Kudos for ${top.name}`),
      });
    }
    return out;
  }, [rows, nudge, message]);

  const summaryText = () => [
    `Shift summary · ${td.day(date, { weekday: true, short: true })}`,
    `• ${online} of ${tot} people online; ${hm(totalSecs / 60)} logged.`,
    `• Average activity ${avgAct == null ? 'not available' : `${avgAct}%`}.`,
    `• ${working.length} working, ${idle.length} idle or on break, ${tot - online} offline.`,
    risks ? `• Open items: ${risks.incidents} open incidents${isAdmin ? `, ${risks.devices} devices waiting for approval` : ''}.` : '',
  ].filter(Boolean).join('\n');

  const openSummary = () => {
    const text = summaryText();
    modal({
      title: 'Shift summary',
      body: <textarea className="in" rows={7} defaultValue={text} id="sum-body" />,
      foot: (
        <>
          <button type="button" className="btn" onClick={closeModal}>Close</button>
          <button type="button" className="btn p" onClick={() => {
            const v = (document.getElementById('sum-body') as HTMLTextAreaElement | null)?.value ?? text;
            navigator.clipboard.writeText(v).then(() => toast('Copied to clipboard'), () => toast('Couldn’t copy. Select the text and copy it.', 'warn'));
          }}><Icon name="copy" size={14} />Copy</button>
        </>
      ),
    });
  };

  const name = firstName(user?.name || '');
  const riskTotal = risks ? risks.incidents + risks.devices : null;

  return (
    <>
      <section>
        <p className="big" style={{ marginTop: 0 }}>
          {greeting(td.zone)}, {name}.{' '}
          {loading ? 'Loading your team…' : tot === 0 ? 'No one is being tracked yet.' : (
            <>
              <span className="hl">{online} of {tot}</span> people are online and the team has logged{' '}
              <span className="hl">{hm(totalSecs / 60)}</span> this shift
              {idle.length > 0 ? <>, with <span className="hw">{idle.length} idle or on break</span> right now.</> : '.'}
            </>
          )}
        </p>
        <div className="row" style={{ marginTop: 18 }}>
          {canMonitorAll(role) && (
            <button type="button" className="btn p" onClick={() => router.push('/live')}>
              Open live <Icon name="arrow" size={14} color="#0C0F14" />
            </button>
          )}
          {canViewFlags(role) && <button type="button" className="btn" onClick={() => router.push('/review')}>Review queue</button>}
          <button type="button" className="btn" onClick={openSummary}>Shift summary</button>
        </div>
        {error && <div className="note" style={{ marginTop: 10, color: 'var(--amber)' }}>{error}</div>}
      </section>

      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h2>At a glance</h2>
        <Seg options={['Shift', 'Week', 'Month'] as const} value={range} onChange={setRange} label="Range" />
      </div>

      <div className="kpis">
        <div className="kpi">
          <div className="l">{kpi.onlineLabel}</div>
          <div className="v">{kpi.online}</div>
          {range === 'Shift' && tot > 0 && (
            <div style={{ display: 'flex', gap: 2, marginTop: 10 }}>
              <span style={{ flex: working.length, height: 4, borderRadius: 2, background: 'var(--green)' }} />
              <span style={{ flex: idle.length, height: 4, borderRadius: 2, background: 'var(--amber)' }} />
              <span style={{ flex: tot - online, height: 4, borderRadius: 2, background: 'var(--line2)' }} />
            </div>
          )}
        </div>
        <div className="kpi"><div className="l">Hours logged</div><div className="v">{kpi.hours}</div></div>
        <div className="kpi">
          <div className="l">Avg activity</div>
          <div className="v">{kpi.act == null ? '—' : `${kpi.act}%`}</div>
          <div className="d" style={{ color: 'var(--ink2)' }}>keyboard and mouse</div>
        </div>
        {canMonitorAll(role) && (
          <button type="button" className="kpi" onClick={() => router.push('/incidents')} style={{ border: 0, textAlign: 'left', color: 'inherit' }}>
            <div className="l">Open risks</div>
            <div className="v" style={{ color: 'var(--amber)' }}>{riskTotal ?? '…'}</div>
            <div className="d" style={{ color: 'var(--ink2)' }}>
              {risks ? `${risks.incidents} ${risks.incidents === 1 ? "incident" : "incidents"}${isAdmin ? ` · ${risks.devices} devices waiting` : ''} →` : 'Checking…'}
            </div>
          </button>
        )}
      </div>

      <BriefingPins />

      <div className="grid">
        <section className="card pad span2">
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <h2>Shift pulse <span className="note mono">{zoneShort(td.workspaceZone || workspaceTimeZone())}</span></h2>
            <div className="row" style={{ gap: 14, fontSize: 12, color: 'var(--ink2)' }}>
              <span className="row" style={{ gap: 6 }}><span className="dot" style={{ background: 'var(--lime)', borderRadius: 3 }} />Working</span>
              <span className="row" style={{ gap: 6 }}><span className="dot" style={{ background: 'var(--amber)', borderRadius: 3 }} />Idle</span>
            </div>
          </div>
          <div style={{ position: 'relative', display: 'flex', alignItems: 'flex-end', gap: 6, height: 190, marginTop: 24 }}>
            {pulse.map((c, k) => k <= nowHour ? (
              <div key={k} title={`${HOURS[k]}: ${c.w} working, ${c.i} idle`}
                style={{ flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', alignItems: 'center', height: '100%', gap: 3 }}>
                {c.i > 0 && <div style={{ width: '100%', maxWidth: 30, height: (c.i / peak) * 180, background: 'var(--amber)', borderRadius: 6 }} />}
                {c.w > 0 && <div style={{ width: '100%', maxWidth: 30, height: (c.w / peak) * 180, background: 'var(--lime)', borderRadius: 6 }} />}
              </div>
            ) : (
              <div key={k} style={{ flex: 1, display: 'flex', alignItems: 'flex-end', justifyContent: 'center', height: '100%' }}>
                <div style={{ width: '100%', maxWidth: 30, height: 26, border: '1px dashed var(--line2)', borderRadius: 6 }} />
              </div>
            ))}
          </div>
          <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
            {HOURS.map((l, k) => (
              <div key={l} className="mono" style={{ flex: 1, textAlign: 'center', fontSize: 10.5, color: k === nowHour ? 'var(--lime)' : 'var(--mute)' }}>{l}</div>
            ))}
          </div>
        </section>

        <section className="card pad" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <h2>Everyone</h2>
            {canMonitorAll(role) && <button type="button" className="btn sm gh" onClick={() => router.push('/live')}>Live <Icon name="arrow" size={13} /></button>}
          </div>
          {rows.length ? (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5,minmax(0,1fr))', gap: 8 }}>
              {rows.map((p) => {
                const c = p.current_status === 'working' ? ['var(--success-soft)', 'var(--success)', 'color-mix(in srgb, var(--success) 35%, transparent)']
                  : p.current_status === 'idle' || p.current_status === 'on_break' ? ['var(--warning-soft)', 'var(--warning)', 'color-mix(in srgb, var(--warning) 35%, transparent)']
                  : ['var(--s1)', 'var(--placeholder)', 'var(--line)'];
                return (
                  <button key={p.id} type="button" onClick={() => person(p)} title={p.name} aria-label={`${p.name}, ${p.current_status}`}
                    style={{ aspectRatio: '1', borderRadius: 10, fontSize: 11.5, fontWeight: 600, background: c[0], color: c[1], border: `1px solid ${c[2]}` }}>
                    {p.name.split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase()}
                  </button>
                );
              })}
            </div>
          ) : <div className="empty" style={{ padding: 18 }}>{loading ? 'Loading…' : 'No one to show yet.'}</div>}
          <div className="row note" style={{ gap: 12 }}>
            <span style={{ color: 'var(--green)' }}>● {working.length} working</span>
            <span style={{ color: 'var(--amber)' }}>● {idle.length} idle</span>
            <span>● {tot - online} offline</span>
          </div>
        </section>
      </div>

      <section className="card">
        <div className="hd">
          <div><h2>People to watch</h2><div className="note">Each person is here for the reason shown</div></div>
          <button type="button" className="btn sm gh" onClick={() => router.push('/timeline')}>Open timeline <Icon name="arrow" size={13} /></button>
        </div>
        {watch.length ? (
          <div className="list">
            {watch.map(({ p, why, tone, label, run }) => (
              <div className="li" key={p.id + why}>
                <button type="button" className="av" onClick={() => person(p)} style={{ border: 0, width: 36, height: 36 }} aria-label={`Open ${p.name}`}>
                  {p.name.split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase()}
                </button>
                <div style={{ flex: '1 1 160px' }}>
                  <div style={{ fontWeight: 500 }}>{p.name}</div>
                  <div className="note">{p.department || p.email || ''}</div>
                </div>
                <span className={`pill ${tone}`}>{why}</span>
                {canMessage && <button type="button" className="btn sm" onClick={run}>{label}</button>}
              </div>
            ))}
          </div>
        ) : <div className="empty">{loading ? 'Loading…' : 'Nobody needs attention right now.'}</div>}
      </section>
    </>
  );
}
