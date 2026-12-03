'use client';

// Tenants (prototype pTenants). "Create tenant" stays hidden until tenant
// data isolation ships (PHASE7_PLAN.md, 7.1–7.2).

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { Bar, Card, Chips, Empty, Icon, PageHead, Pill, Who, downloadText, toCsv } from '@/components/ui';
import { TenantStatus, overSeats, regionLabel, type Tenant } from '@/components/platform/tenant-ui';
import { pfetch } from '@/lib/platform/client';

type Filter = 'All' | 'Active' | 'Trial' | 'Suspended' | 'Attention';

export default function TenantsPage() {
  const [tenants, setTenants] = useState<Tenant[] | null>(null);
  const [error, setError] = useState('');
  const [f, setF] = useState<Filter>('All');
  const [q, setQ] = useState('');

  useEffect(() => { pfetch<{ tenants: Tenant[] }>('/api/platform/tenants').then((d) => setTenants(d.tenants)).catch((e) => setError(e.message)); }, []);

  const attention = (t: Tenant) => overSeats(t) || t.status !== 'active';
  const list = useMemo(() => (tenants || []).filter((t) => (
    (f === 'All' || (f === 'Attention' ? attention(t) : t.status === f.toLowerCase()))
    && (!q || `${t.name} ${t.owner_email || ''} ${t.region} ${t.slug || ''}`.toLowerCase().includes(q.toLowerCase()))
  )), [tenants, f, q]);

  if (error) return <Card pad><span role="alert">{error}</span></Card>;
  if (!tenants) return <Empty>Loading tenants…</Empty>;

  const seats = tenants.reduce((a, t) => a + (t.usage?.seatsUsed || 0), 0);
  const count = (s: string) => tenants.filter((t) => t.status === s).length;
  const exportCsv = () => downloadText('tenants.csv', toCsv([
    ['Company', 'Owner', 'Plan', 'Seat limit', 'Seats used', 'Online', 'Region', 'Status'],
    ...tenants.map((t) => [t.name, t.owner_email || '', t.plan || '', t.seat_limit ?? '', t.usage?.seatsUsed ?? '', t.usage?.agentsOnline ?? '', regionLabel(t.region), t.status]),
  ]));

  return (
    <>
      <PageHead sub={`${tenants.length} ${tenants.length === 1 ? 'company' : 'companies'} · ${seats} seats in use`} title="Tenants"
        right={<button type="button" className="btn" onClick={exportCsv}><Icon name="download" size={14} />Export</button>} />
      <Card title={
        <Chips<Filter> value={f} onChange={setF} options={[
          ['All', tenants.length],
          ['Active', count('active')],
          ['Trial', count('trial')],
          ['Suspended', count('suspended')],
          ['Attention', tenants.filter(attention).length],
        ]} />
      } right={(
        <>
          <label htmlFor="tenq" className="sr">Search tenants</label>
          <input id="tenq" className="in" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search company, owner, region" style={{ width: 230, height: 34 }} />
        </>
      )}>
        {list.length === 0 ? <Empty>No tenants match.</Empty> : (
          <div className="scroll">
            <table className="stack">
              <thead><tr><th>Company</th><th>Plan</th><th>Seats</th><th>Online</th><th>Region</th><th>Status</th></tr></thead>
              <tbody>
                {list.map((t) => {
                  const used = t.usage?.seatsUsed;
                  return (
                    <tr key={t.id}>
                      <td>
                        <Link href={`/platform/tenants/${t.id}`} style={{ color: 'inherit' }}>
                          <Who name={t.name} detail={t.owner_email || 'No owner set'} />
                        </Link>
                        {t.is_platform_home && <span style={{ marginLeft: 8 }}><Pill tone="l">Your company</Pill></span>}
                      </td>
                      <td>{t.plan ? <Pill tone={t.plan === 'BPO' || t.plan === 'Enterprise' ? 'l' : t.plan === 'Pulse AI' ? 'b' : 'n'}>{t.plan}</Pill> : <span className="note">Not set</span>}</td>
                      <td>
                        {used == null ? <span className="note">—</span> : (
                          <div className="row" style={{ flexWrap: 'nowrap', gap: 8 }}>
                            {t.seat_limit != null && <span style={{ width: 70 }}><Bar pct={(used / Math.max(1, t.seat_limit)) * 100} color={overSeats(t) ? 'var(--red)' : undefined} /></span>}
                            <span className="mono" style={overSeats(t) ? { color: '#FF9A9A' } : undefined}>{used}{t.seat_limit != null ? `/${t.seat_limit}` : ''}</span>
                          </div>
                        )}
                      </td>
                      <td className="mono">{t.usage?.agentsOnline ?? '—'}</td>
                      <td className="sub">{regionLabel(t.region)}</td>
                      <td><TenantStatus t={t} /></td>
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
