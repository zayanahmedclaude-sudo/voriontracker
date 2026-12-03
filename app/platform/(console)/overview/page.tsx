'use client';

// Platform overview (prototype pPlatform): every company on Shiftora at a
// glance, what needs attention, tenants by plan and recent platform activity.
// Revenue (MRR) waits for billing (decision D3), so it isn't shown.

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { Bar, Card, Empty, Kpis, PageHead, Pill } from '@/components/ui';
import { daysLeft, overSeats, type Tenant } from '@/components/platform/tenant-ui';
import { fmtWhen, pfetch } from '@/lib/platform/client';

type Event = { id: string; at: string; actor_label: string; action: string };
type Signup = { id: string; company_name: string; owner_email: string; created_at: string };

export default function PlatformOverview() {
  const [tenants, setTenants] = useState<Tenant[] | null>(null);
  const [events, setEvents] = useState<Event[]>([]);
  const [signups, setSignups] = useState<Signup[]>([]);
  const [error, setError] = useState('');

  useEffect(() => {
    pfetch<{ tenants: Tenant[] }>('/api/platform/tenants').then((d) => setTenants(d.tenants)).catch((e) => setError(e.message));
    pfetch<{ events: Event[] }>('/api/platform/audit?limit=6').then((d) => setEvents(d.events)).catch(() => undefined);
    pfetch<{ signups: Signup[] }>('/api/platform/settings').then((d) => setSignups(d.signups || [])).catch(() => undefined);
  }, []);

  const attention = useMemo(() => {
    const out: Array<{ t: Tenant; why: string; tone: 'r' | 'a' | 'b' }> = [];
    for (const t of tenants || []) {
      if (t.status === 'suspended') out.push({ t, why: `Suspended${t.suspended_reason ? `: ${t.suspended_reason}` : ''}`, tone: 'r' });
      else if (overSeats(t)) out.push({ t, why: `Uses ${t.usage?.seatsUsed} of ${t.seat_limit} seats`, tone: 'a' });
      else if (t.status === 'trial' && t.trial_ends_at && daysLeft(t.trial_ends_at) <= 7) out.push({ t, why: `Trial ends in ${daysLeft(t.trial_ends_at)} day${daysLeft(t.trial_ends_at) === 1 ? '' : 's'}`, tone: 'b' });
      else if (!t.is_platform_home && (t.usage?.devices ?? 0) > 0 && t.usage?.agentsOnline === 0 && t.usage?.lastActivity && Date.now() - new Date(t.usage.lastActivity).getTime() > 3 * 86_400_000) {
        out.push({ t, why: 'No agents online for 3+ days', tone: 'a' });
      }
    }
    return out;
  }, [tenants]);

  if (error) return <Card pad><span role="alert">{error}</span></Card>;
  if (!tenants) return <Empty>Loading…</Empty>;

  const seats = tenants.reduce((a, t) => a + (t.usage?.seatsUsed || 0), 0);
  const online = tenants.reduce((a, t) => a + (t.usage?.agentsOnline || 0), 0);
  const shots = tenants.reduce((a, t) => a + (t.usage?.screenshotsThisMonth || 0), 0);
  const byPlan = Object.entries(tenants.reduce<Record<string, number>>((m, t) => { const k = t.plan || 'Not set'; m[k] = (m[k] || 0) + 1; return m; }, {})).sort((a, b) => b[1] - a[1]);

  return (
    <>
      <PageHead sub="Every company on Shiftora, in one place" title="Platform overview"
        right={<><Link className="btn" href="/platform/announcements">Announce</Link><Link className="btn p" href="/platform/tenants">Tenants</Link></>} />
      <section className="aicard">
        <p className="big" style={{ fontSize: 'clamp(18px,2.2vw,26px)', margin: 0 }}>
          <span className="hl">{tenants.length} {tenants.length === 1 ? 'company' : 'companies'}</span> and <span className="hl">{seats} seats</span> in use, with <span className="hl">{online} agents online</span> now.
          {' '}{attention.length ? <>{attention.length} {attention.length === 1 ? 'needs' : 'need'} attention, led by {attention[0].t.name}.</> : 'Nothing needs attention.'}
          {signups.length ? <> {signups.length} sign-up{signups.length === 1 ? ' is' : 's are'} waiting for approval.</> : null}
        </p>
      </section>
      <Kpis items={[
        { label: 'Companies', value: tenants.length, delta: `${tenants.filter((t) => t.status === 'trial').length} on trial` },
        { label: 'Seats in use', value: seats },
        { label: 'Agents online', value: online },
        { label: 'Screenshots this month', value: shots.toLocaleString() },
      ]} />
      <div className="grid">
        <Card title="Needs attention" className="span2" right={<span className="note">{attention.length}</span>}>
          {attention.length || signups.length ? (
            <div className="list">
              {signups.map((g) => (
                <div className="li" key={g.id}>
                  <span style={{ flex: 1 }}><b style={{ fontWeight: 500 }}>{g.company_name}</b><span className="note" style={{ display: 'block' }}>Sign-up waiting · {g.owner_email} · {fmtWhen(g.created_at)}</span></span>
                  <Link className="btn sm" href="/platform/settings">Review</Link>
                </div>
              ))}
              {attention.map(({ t, why, tone }) => (
                <div className="li" key={t.id}>
                  <span style={{ flex: 1 }}><b style={{ fontWeight: 500 }}>{t.name}</b><span className="note" style={{ display: 'block' }}>{t.owner_email || 'No owner'}</span></span>
                  <Pill tone={tone}>{why}</Pill>
                  <Link className="btn sm" href={`/platform/tenants/${t.id}`}>Open</Link>
                </div>
              ))}
            </div>
          ) : <Empty>Every company looks healthy.</Empty>}
        </Card>
        <Card pad style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <h2>Companies by plan</h2>
          {byPlan.map(([p, n]) => (
            <div key={p}>
              <div className="row" style={{ justifyContent: 'space-between', fontSize: 13 }}><span>{p}</span><span className="mono">{n}</span></div>
              <div style={{ marginTop: 6 }}><Bar pct={(n / tenants.length) * 100} /></div>
            </div>
          ))}
          <div style={{ borderTop: '1px solid #1F2530', paddingTop: 12 }}>
            <div className="note">Recent platform activity</div>
            {events.length ? events.map((a) => (
              <div key={a.id} style={{ fontSize: 12.5, marginTop: 8 }}>{a.action}<div className="note">{a.actor_label} · {fmtWhen(a.at)}</div></div>
            )) : <div className="note" style={{ marginTop: 8 }}>No activity yet.</div>}
            <Link className="btn sm gh" href="/platform/audit" style={{ marginTop: 8 }}>Full audit</Link>
          </div>
        </Card>
      </div>
    </>
  );
}
