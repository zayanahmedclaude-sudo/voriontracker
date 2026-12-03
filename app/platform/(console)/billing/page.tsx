'use client';

// Plans & billing (prototype pBilling). Payments are postponed (decision D3), so
// this is the plan, seat and trial record per company, set by hand on each
// tenant: who is over their seats, whose trial is ending, and companies by plan.

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { Bar, Card, Chips, Empty, Icon, Kpis, Note, PageHead, Pill, Who, downloadText, toCsv } from '@/components/ui';
import { TenantStatus, daysLeft, overSeats, type Tenant } from '@/components/platform/tenant-ui';
import { fmtWhen, pfetch } from '@/lib/platform/client';

type Filter = 'All' | 'Trials' | 'Over seats' | 'No plan';

export default function BillingPage() {
  const [tenants, setTenants] = useState<Tenant[] | null>(null);
  const [error, setError] = useState('');
  const [f, setF] = useState<Filter>('All');
  useEffect(() => { pfetch<{ tenants: Tenant[] }>('/api/platform/tenants').then((d) => setTenants(d.tenants)).catch((e) => setError(e.message)); }, []);

  const list = useMemo(() => (tenants || []).filter((t) => f === 'All'
    || (f === 'Trials' && t.status === 'trial')
    || (f === 'Over seats' && overSeats(t))
    || (f === 'No plan' && !t.plan)), [tenants, f]);

  if (error) return <Card pad><span role="alert">{error}</span></Card>;
  if (!tenants) return <Empty>Loading…</Empty>;

  const trials = tenants.filter((t) => t.status === 'trial');
  const ending = trials.filter((t) => t.trial_ends_at && daysLeft(t.trial_ends_at) <= 7);
  const over = tenants.filter(overSeats);
  const limit = tenants.reduce((a, t) => a + (t.seat_limit || 0), 0);
  const used = tenants.reduce((a, t) => a + (t.usage?.seatsUsed || 0), 0);
  const exportCsv = () => downloadText('plans-and-seats.csv', toCsv([
    ['Company', 'Owner', 'Plan', 'Status', 'Trial ends', 'Seat limit', 'Seats used'],
    ...tenants.map((t) => [t.name, t.owner_email || '', t.plan || '', t.status, t.trial_ends_at ? t.trial_ends_at.slice(0, 10) : '', t.seat_limit ?? '', t.usage?.seatsUsed ?? '']),
  ]));

  return (
    <>
      <PageHead sub="Plans, seats and trials for every company" title="Plans & billing"
        right={<button type="button" className="btn" onClick={exportCsv}><Icon name="download" size={14} />Export</button>} />
      <Note>Payments aren’t connected yet, so nothing is charged here. Plans, seat limits and trial dates are set on each tenant’s page and are what companies are held to.</Note>
      <Kpis items={[
        { label: 'Seats in use', value: <>{used}{limit ? <span style={{ fontSize: 15, color: 'var(--mute)' }}>/{limit}</span> : null}</>, delta: limit ? 'of seats sold' : 'no limits set' },
        { label: 'On trial', value: trials.length, delta: ending.length ? `${ending.length} ending this week` : undefined, deltaColor: ending.length ? 'var(--amber)' : undefined },
        { label: 'Over seats', value: over.length, valueColor: over.length ? '#FF9A9A' : undefined },
        { label: 'No plan set', value: tenants.filter((t) => !t.plan).length },
      ]} />
      <Card title={<Chips<Filter> value={f} onChange={setF} options={[['All', tenants.length], ['Trials', trials.length], ['Over seats', over.length], ['No plan', tenants.filter((t) => !t.plan).length]]} />}>
        {list.length === 0 ? <Empty>Nothing here.</Empty> : (
          <div className="scroll">
            <table className="stack">
              <thead><tr><th>Company</th><th>Plan</th><th>Seats</th><th>Trial</th><th>Status</th><th><span className="sr">Open</span></th></tr></thead>
              <tbody>
                {list.map((t) => {
                  const u = t.usage?.seatsUsed;
                  return (
                    <tr key={t.id}>
                      <td><Who name={t.name} detail={t.owner_email || 'No owner set'} /></td>
                      <td>{t.plan ? <Pill tone="n">{t.plan}</Pill> : <span className="note">Not set</span>}</td>
                      <td>
                        <div className="row" style={{ flexWrap: 'nowrap', gap: 8 }}>
                          {t.seat_limit != null && u != null && <span style={{ width: 70 }}><Bar pct={(u / Math.max(1, t.seat_limit)) * 100} color={overSeats(t) ? 'var(--red)' : undefined} /></span>}
                          <span className="mono" style={overSeats(t) ? { color: '#FF9A9A' } : undefined}>{u ?? '—'}{t.seat_limit != null ? `/${t.seat_limit}` : ''}</span>
                        </div>
                      </td>
                      <td className="sub">{t.status === 'trial' && t.trial_ends_at ? `${daysLeft(t.trial_ends_at)} days left · ${fmtWhen(t.trial_ends_at).split(',')[0]}` : '—'}</td>
                      <td><TenantStatus t={t} /></td>
                      <td style={{ textAlign: 'right' }}><Link className="btn sm" href={`/platform/tenants/${t.id}`}>Open</Link></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  );
}
