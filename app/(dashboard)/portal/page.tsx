'use client';

// Client portal (prototype pPortal): what a client sees of the staff assigned
// to them: who is on shift, hours, today's timeline, the week, approved
// screenshots (when shared and allowed) and their invoices. Every time is
// shown in the client's time zone. Staff with Clients → View see a preview
// of any client (?client=).

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore } from '@/store/auth';
import { Icon, Kpis, PageHead, Pill, hm, downloadText, toCsv, type Tone } from '@/components/ui';
import { HC, MigrationNote } from '@/components/portal';
import { useAccess } from '@/lib/useAccess';
import { fmtDateTime, fmtDay, fmtTime, zoneCity, zoneShort, type LocalePrefs } from '@/lib/format';
import { hoursText, money } from '@/lib/client-format';

type Seg = { type: string; start: string; end: string };
type Person = {
  id: string; name: string; followsHours: boolean; live: boolean;
  attendance: { status: string; tone: string; checkIn: string | null; lateMin: number } | null;
  adherencePct: number | null; todayMin: number; weekMin: number; days: Array<number | null>;
  shift: { startUtc: string | null; endUtc: string | null } | null; segments: Seg[];
};
type Invoice = { id: string; number: string; period_start: string; period_end: string; minutes: number; rate: number; amount: number; currency: string; status: string };
type Data = {
  migrated: boolean; linked: boolean; portalOff?: boolean; preview: boolean; clients?: Array<{ id: string; name: string }>;
  client?: { id: string; name: string; timeZone: string; currency: string; billRate: number; basis: string; hours: { timeZone: string; start: string; end: string; workDays: number[] } };
  today?: string; week?: { start: string; dates: string[]; prev: string; next: string | null };
  window?: { start: string; end: string };
  people?: Person[]; totals?: { weekMin: number; billableMin: number; amount: number; onShift: number };
  summary?: string[]; invoices?: Invoice[]; canShots?: boolean;
};
type Shots = { shared: boolean; blur?: boolean; items: Array<{ id: string; name: string; capturedAt: string; url: string }> };

export default function PortalPage() {
  const { token } = useAuthStore();
  const { access } = useAccess();
  const router = useRouter();
  const prefs: LocalePrefs = { dateFormat: access?.settings.dateFormat, clock24h: access?.settings.clock24h, weekStart: access?.settings.weekStart };
  const [query, setQuery] = useState<{ client: string | null; week: string | null } | null>(null);
  const [data, setData] = useState<Data | null>(null);
  const [shots, setShots] = useState<Shots | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const sp = new URLSearchParams(window.location.search);
    setQuery({ client: sp.get('client'), week: sp.get('week') });
  }, []);

  const load = useCallback(async () => {
    if (!token || !query) return;
    const qs = new URLSearchParams();
    if (query.client) qs.set('client', query.client);
    if (query.week) qs.set('week', query.week);
    try {
      const d = await apiFetch<Data>(`/api/portal?${qs}`, { token, expect: 'json' });
      setData(d);
      setError('');
      setShots(null);
      if (d.canShots && d.client) {
        const s = new URLSearchParams({ client: d.client.id, ...(d.week ? { week: d.week.start } : {}) });
        apiFetch<Shots>(`/api/portal/screenshots?${s}`, { token, expect: 'json' }).then(setShots).catch(() => setShots(null));
      }
    } catch (e: any) { setError(e?.message || 'Couldn’t load the portal'); }
  }, [token, query]);
  useEffect(() => { void load(); }, [load]);

  const go = (next: { client?: string | null; week?: string | null }) => {
    const q = { client: query?.client ?? null, week: query?.week ?? null, ...next };
    const qs = new URLSearchParams();
    if (q.client) qs.set('client', q.client);
    if (q.week) qs.set('week', q.week);
    router.replace(`/portal${qs.toString() ? `?${qs}` : ''}`);
    setQuery(q);
  };

  if (!data) return error ? <div className="card empty">{error}</div> : <div className="empty">Loading your team…</div>;
  if (!data.migrated) return <><PageHead title="Team view" /><MigrationNote file="migrations/20261208_clients.sql" /></>;
  if (!data.linked || !data.client || !data.week || !data.people || !data.totals) {
    return (
      <>
        <PageHead title="Team view" />
        <div className="card empty">
          {data.preview ? 'No clients yet. Create one in Clients to preview its portal.'
            : data.portalOff ? 'The portal for your account is turned off. Ask your account manager to turn it on.'
            : 'Your sign-in isn’t linked to a client account yet. Ask your account manager to add you as a portal user.'}
        </div>
      </>
    );
  }

  const c = data.client;
  const zone = c.timeZone;
  const people = data.people;
  const t = data.totals;
  const company = access?.settings.companyName || 'your provider';
  const adh = people.filter((p) => p.adherencePct != null);
  const time = (iso: string | null | undefined) => (iso ? fmtTime(iso, zone, prefs) : '—');

  // Timeline scale: the report day, labelled in the client's zone.
  const w0 = new Date(data.window!.start).getTime();
  const w1 = new Date(data.window!.end).getTime();
  const pct = (iso: string) => Math.max(0, Math.min(100, ((new Date(iso).getTime() - w0) / (w1 - w0)) * 100));
  const step = Math.max(1, Math.ceil((w1 - w0) / 3_600_000 / 8));
  const ticks: number[] = [];
  for (let x = Math.ceil(w0 / 3_600_000) * 3_600_000; x < w1; x += step * 3_600_000) ticks.push(x);

  const weeklyCsv = () => downloadText(`${c.name.toLowerCase().replace(/\W+/g, '-')}-week-${data.week!.start}.csv`, toCsv([
    ['Client', c.name], ['Time zone', zone], ['Week of', data.week!.start], [],
    ['Agent', 'Attendance today', `Started (${zoneShort(zone)})`, 'Hours today', 'Adherence %', ...data.week!.dates, 'Week hours'],
    ...people.map((p) => [p.name, p.attendance?.status || '', time(p.attendance?.checkIn), (p.todayMin / 60).toFixed(2), p.adherencePct ?? '',
      ...p.days.map((m) => (m == null ? '' : (m / 60).toFixed(2))), (p.weekMin / 60).toFixed(2)]),
    [], ...(data.summary || []).map((s) => [s]),
  ]));

  return (
    <>
      <PageHead sub={`Agents provided by ${company} · read-only · times in ${zoneCity(zone)} time (${zoneShort(zone)})`} title={`${c.name} · team view`}
        right={<>
          {data.preview && (data.clients?.length || 0) > 1 && (
            <select className="in" aria-label="Preview client" value={c.id} onChange={(e) => go({ client: e.target.value, week: null })} style={{ width: 'auto' }}>
              {data.clients!.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
            </select>
          )}
          <button type="button" className="btn sm" onClick={() => go({ week: data.week!.prev })} aria-label="Previous week"><Icon name="chev" size={12} style={{ transform: 'rotate(180deg)' }} /></button>
          <button type="button" className="btn sm" disabled={!data.week.next} onClick={() => go({ week: data.week!.next })} aria-label="Next week"><Icon name="chev" size={12} /></button>
          <button type="button" className="btn" onClick={weeklyCsv}><Icon name="download" size={14} />Download report</button>
        </>} />
      {data.preview && <div className="card row" style={{ gap: 12, padding: '12px 16px' }}><span className="pill b">Preview</span><span className="sub" style={{ flex: 1 }}>This is what {c.name}’s portal users see.</span></div>}
      <Kpis items={[
        { label: 'Agents on shift', value: `${t.onShift}/${people.length}` },
        { label: `Hours · week of ${fmtDay(data.week.start, prefs, { short: true })}`, value: hm(t.weekMin) },
        { label: 'Avg. adherence today', value: adh.length ? `${Math.round(adh.reduce((a, p) => a + (p.adherencePct || 0), 0) / adh.length)}%` : '—' },
        { label: 'Billed this period', value: money(t.amount, c.currency), delta: `${hm(t.billableMin)} × ${money(c.billRate, c.currency)}/h` },
      ]} />

      <section className="card">
        <div className="hd"><h2>Your agents today</h2><span className="note">Your hours: {hoursText(c.hours, prefs)}. Aggregates only; personal details aren’t shared.</span></div>
        <div className="scroll">
          <table className="stack">
            <thead><tr><th>Agent</th><th>Attendance</th><th>Started</th><th style={{ textAlign: 'right' }}>Hours today</th><th style={{ textAlign: 'right' }}>Adherence</th></tr></thead>
            <tbody>
              {people.map((p) => (
                <tr key={p.id}>
                  <td data-l="Agent">{p.name}</td>
                  <td data-l="Attendance">{p.attendance ? <Pill tone={p.attendance.tone as Tone}>{p.attendance.status}</Pill> : '—'}</td>
                  <td data-l="Started" className="mono">{time(p.attendance?.checkIn)}</td>
                  <td data-l="Hours today" className="mono" style={{ textAlign: 'right' }}>{hm(p.todayMin)}</td>
                  <td data-l="Adherence" className="mono" style={{ textAlign: 'right' }}>{p.adherencePct == null ? '—' : `${p.adherencePct}%`}</td>
                </tr>
              ))}
              {!people.length && <tr><td colSpan={5}><div className="empty">No agents are assigned to your account yet.</div></td></tr>}
            </tbody>
          </table>
        </div>
      </section>

      {people.length > 0 && (
        <section className="card">
          <div className="hd"><h2>Timeline · {fmtDay(data.today!, prefs, { weekday: true, short: true })}</h2>
            <span className="row note" style={{ gap: 10 }}>{(['work', 'idle', 'break'] as const).map((k) => <span key={k} className="row" style={{ gap: 4 }}><span className="dot" style={{ background: HC[k] }} />{k[0].toUpperCase() + k.slice(1)}</span>)}</span></div>
          <div className="list">
            {people.map((p) => (
              <div key={p.id} className="li" style={{ gap: 12 }}>
                <span style={{ width: 150, flexShrink: 0 }}>{p.name}</span>
                <span style={{ position: 'relative', flex: 1, height: 16, borderRadius: 5, background: 'var(--s3)', overflow: 'hidden' }}
                  role="img" aria-label={`${p.name}: ${p.segments.map((s) => `${s.type} ${time(s.start)}–${time(s.end)}`).join(', ') || 'no tracked time'}`}>
                  {p.shift?.startUtc && p.shift.endUtc && (
                    <i style={{ position: 'absolute', top: 0, bottom: 0, left: `${pct(p.shift.startUtc)}%`, width: `${pct(p.shift.endUtc) - pct(p.shift.startUtc)}%`, border: '1px dashed var(--line2)', borderRadius: 5 }} title={`Shift ${time(p.shift.startUtc)}–${time(p.shift.endUtc)}`} />
                  )}
                  {p.segments.map((s, i) => (
                    <i key={i} style={{ position: 'absolute', top: 3, bottom: 3, left: `${pct(s.start)}%`, width: `${Math.max(0.3, pct(s.end) - pct(s.start))}%`, background: HC[s.type] || HC.offline, borderRadius: 3 }} title={`${s.type} ${time(s.start)}–${time(s.end)}`} />
                  ))}
                </span>
                <span className="mono" style={{ fontSize: 12, width: 62, textAlign: 'right' }}>{hm(p.todayMin)}</span>
              </div>
            ))}
            <div className="li note" style={{ gap: 12 }}>
              <span style={{ width: 150, flexShrink: 0 }}>{zoneShort(zone)}</span>
              <span style={{ position: 'relative', flex: 1, height: 14 }}>
                {ticks.map((x) => <span key={x} className="mono" style={{ position: 'absolute', left: `${((x - w0) / (w1 - w0)) * 100}%`, fontSize: 11 }}>{fmtTime(new Date(x), zone, prefs)}</span>)}
              </span>
              <span style={{ width: 62 }} />
            </div>
          </div>
        </section>
      )}

      <section className="card">
        <div className="hd"><h2>This week</h2><span className="note">{fmtDay(data.week.dates[0], prefs, { short: true })} – {fmtDay(data.week.dates[6], prefs, { short: true })}</span></div>
        {(data.summary || []).length > 0 && <div className="pad" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>{data.summary!.map((s, i) => <span key={i} className="sub">{s}</span>)}</div>}
        <div className="scroll">
          <table className="stack">
            <thead><tr><th>Agent</th>{data.week.dates.map((d) => <th key={d} style={{ textAlign: 'right' }}>{fmtDay(d, prefs, { weekday: true, short: true }).split(' ').slice(0, 2).join(' ')}</th>)}<th style={{ textAlign: 'right' }}>Total</th></tr></thead>
            <tbody>
              {people.map((p) => (
                <tr key={p.id}><td data-l="Agent">{p.name}</td>{p.days.map((m, i) => <td key={i} data-l={fmtDay(data.week!.dates[i], prefs, { weekday: true, short: true }).split(' ').slice(0, 2).join(' ')} className="mono" style={{ textAlign: 'right' }}>{m == null ? '—' : m ? hm(m) : '0h'}</td>)}<td data-l="Total" className="mono" style={{ textAlign: 'right' }}><b>{hm(p.weekMin)}</b></td></tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {data.canShots && (
        <section className="card">
          <div className="hd"><h2>Screenshots</h2><span className="note">Approved captures inside your hours. Flagged screenshots are never shared.</span></div>
          {!shots ? <div className="empty">Loading…</div> : !shots.items.length ? <div className="empty">No screenshots to show for this week.</div> : (
            <div className="pad" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(180px,1fr))', gap: 10 }}>
              {shots.items.map((s) => (
                <figure key={s.id} style={{ margin: 0 }}>
                  <a href={s.url} target="_blank" rel="noreferrer"><img src={s.url} alt={`${s.name} at ${fmtDateTime(s.capturedAt, zone, prefs)}`} loading="lazy" style={{ width: '100%', aspectRatio: '16/10', objectFit: 'cover', borderRadius: 8, filter: shots.blur ? 'blur(6px)' : undefined }} /></a>
                  <figcaption className="note">{s.name} · {fmtDateTime(s.capturedAt, zone, prefs)}</figcaption>
                </figure>
              ))}
            </div>
          )}
        </section>
      )}

      <section className="card">
        <div className="hd"><h2>Invoices</h2></div>
        <div className="list">
          {(data.invoices || []).map((i) => (
            <div key={i.id} className="li">
              <span className="mono" style={{ flex: 1 }}>{i.number}</span>
              <span className="note">{fmtDay(i.period_start, prefs, { short: true })} – {fmtDay(i.period_end, prefs, { short: true })}</span>
              <span>{hm(i.minutes)}</span>
              <b className="mono">{money(i.amount, i.currency)}</b>
              {i.status === 'void' && <Pill tone="n">Void</Pill>}
              <a className="btn sm" href={`/invoice/${i.id}`} target="_blank" rel="noreferrer"><Icon name="file" size={12} />View / print</a>
            </div>
          ))}
          {!(data.invoices || []).length && <div className="empty">No invoices yet.</div>}
        </div>
      </section>
    </>
  );
}
