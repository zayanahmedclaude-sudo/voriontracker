'use client';

// Platform health (prototype pPHealth): shared services, the desktop fleet,
// and platform numbers. One region for now; the per-region table arrives
// with data residency (Phase 8).

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { Card, Empty, Icon, Kpis, Note, PageHead, Pill } from '@/components/ui';
import { pfetch } from '@/lib/platform/client';

type Check = { name: string; label: string; status: 'up' | 'down' | 'not_configured'; latencyMs: number | null; message: string | null };
type Data = {
  status: 'ok' | 'degraded' | 'down'; checkedAt: string; checks: Check[];
  fleet: { agentsOnline: number; checkedIn: number; screenshotsLast10m: number; lastScreenshotAt: string | null } | null;
  runtime: { uptimeSeconds: number; nodeVersion: string; memoryRssMb: number; loggedErrors: number; unhandledErrors: number };
  alerts: Array<{ name: string; severity: string; summary: string }>;
  tenants: Record<string, number>; staffOnline: number;
};

const dot = (s: Check['status']) => (s === 'up' ? 'var(--green)' : s === 'down' ? 'var(--red)' : 'var(--mute)');
const uptime = (s: number) => (s >= 86400 ? `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`);

export default function PlatformHealthPage() {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now());

  const load = useCallback(async () => {
    setBusy(true);
    try { setData(await pfetch<Data>('/api/platform/health')); setError(''); } catch (e: any) { setError(e.message); } finally { setBusy(false); }
  }, []);
  useEffect(() => { void load(); const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, [load]);

  if (error && !data) return <Card pad><span role="alert">{error}</span></Card>;
  if (!data) return <Empty>Running checks…</Empty>;
  const ago = Math.max(0, Math.round((now - new Date(data.checkedAt).getTime()) / 1000));
  const down = data.checks.filter((c) => c.status === 'down').length;
  const up = data.checks.filter((c) => c.status === 'up').length;
  const unset = data.checks.filter((c) => c.status === 'not_configured').length;
  const tenantsTotal = Object.values(data.tenants).reduce((a, b) => a + b, 0);

  return (
    <>
      <PageHead sub={`Checked ${ago}s ago`} title="Platform health"
        right={(
          <>
            <Pill tone={data.status === 'ok' ? 'g' : data.status === 'degraded' ? 'a' : 'r'}>{data.status === 'ok' ? 'All systems up' : data.status === 'degraded' ? 'Degraded' : 'Down'}</Pill>
            <button type="button" className="btn" disabled={busy} onClick={() => void load()}><Icon name="refresh" size={14} />{busy ? 'Checking…' : 'Run diagnostics'}</button>
          </>
        )} />
      <Kpis items={[
        { label: 'Services up', value: `${up}/${up + down}`,
          delta: [down ? `${down} down` : 'none down', unset ? `${unset} not configured` : ''].filter(Boolean).join(' · '),
          deltaColor: down ? '#FF9A9A' : 'var(--ink2)' },
        { label: 'Agents online', value: data.fleet?.agentsOnline ?? '—', delta: data.fleet ? `${data.fleet.screenshotsLast10m} screenshots in 10 min` : undefined },
        { label: 'Tenants', value: tenantsTotal, delta: data.tenants.suspended ? `${data.tenants.suspended} suspended` : undefined },
        { label: 'Staff online', value: data.staffOnline },
      ]} />
      <Card title="Shared services" right={<Link className="btn sm" href="/health">Workspace view</Link>}>
        <div className="list">
          {data.checks.map((c) => (
            <div className="li" key={c.name}>
              <span className="dot" style={{ background: dot(c.status) }} />
              <b style={{ fontWeight: 500, flex: 1 }}>{c.label}</b>
              <span className="sub">{c.status === 'not_configured' ? 'Not configured' : c.status === 'down' ? (c.message || 'Down') : c.latencyMs != null ? `${c.latencyMs} ms` : 'Up'}</span>
            </div>
          ))}
        </div>
      </Card>
      {data.alerts.length > 0 && (
        <Card title="Monitoring alerts">
          <div className="list">{data.alerts.map((a, i) => <div className="li" key={i}><Pill tone={a.severity === 'critical' ? 'r' : 'a'}>{a.severity}</Pill><span style={{ flex: 1 }}>{a.name}</span><span className="sub">{a.summary}</span></div>)}</div>
        </Card>
      )}
      <Card pad>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <span className="sub">This server: up {uptime(data.runtime.uptimeSeconds)} · Node {data.runtime.nodeVersion} · {data.runtime.memoryRssMb} MB</span>
          <span className="sub">{data.runtime.loggedErrors} logged errors · {data.runtime.unhandledErrors} unhandled</span>
        </div>
      </Card>
      <Note>One region today. Per-region status appears with data residency.</Note>
    </>
  );
}
