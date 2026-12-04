'use client';

// Tenants (prototype pTenants), with "Create tenant" (Billing permission):
// the owner gets an invitation email to set a password. Each row has a menu
// with Suspend / Resume (Billing permission); Suspend asks for the company's name.

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { Bar, Card, Chips, Empty, Icon, PageHead, Pill, Who, downloadText, toCsv, useUI } from '@/components/ui';
import { useRouter } from 'next/navigation';
import { RowMenu, TenantStatus, overSeats, regionLabel, useTenantActions, type Tenant } from '@/components/platform/tenant-ui';
import { pfetch } from '@/lib/platform/client';

type Filter = 'All' | 'Active' | 'Trial' | 'Suspended' | 'Attention';

export default function TenantsPage() {
  const [tenants, setTenants] = useState<Tenant[] | null>(null);
  const [error, setError] = useState('');
  const [f, setF] = useState<Filter>('All');
  const [q, setQ] = useState('');
  const [plans, setPlans] = useState<string[]>([]);
  const [canCreate, setCanCreate] = useState(false);
  const [canBilling, setCanBilling] = useState(false);
  const { modal, toast } = useUI();
  const router = useRouter();

  const load = () => pfetch<{ tenants: Tenant[]; plans: string[]; canCreate: boolean; can?: { billing: boolean } }>('/api/platform/tenants')
    .then((d) => { setTenants(d.tenants); setPlans(d.plans || []); setCanCreate(!!d.canCreate); setCanBilling(!!d.can?.billing); }).catch((e) => setError(e.message));
  useEffect(() => { void load(); }, []);
  const actions = useTenantActions(() => { void load(); });

  const create = () => modal({
    title: 'Create tenant',
    body: (
      <>
        <div className="fld"><label htmlFor="nt-c">Company name</label><input id="nt-c" className="in" name="company" autoFocus /></div>
        <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit,minmax(160px,1fr))', gap: 10 }}>
          <div className="fld"><label htmlFor="nt-n">Owner name</label><input id="nt-n" className="in" name="ownerName" /></div>
          <div className="fld"><label htmlFor="nt-e">Owner email</label><input id="nt-e" className="in" name="ownerEmail" type="email" /></div>
        </div>
        <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit,minmax(140px,1fr))', gap: 10 }}>
          <div className="fld"><label htmlFor="nt-p">Plan</label><select id="nt-p" className="in" name="plan" defaultValue="">{[['', 'Not set'], ...plans.map((p) => [p, p])].map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></div>
          <div className="fld"><label htmlFor="nt-s">Seats</label><input id="nt-s" className="in" name="seatLimit" inputMode="numeric" placeholder="No limit" /></div>
          <div className="fld"><label htmlFor="nt-st">Status</label><select id="nt-st" className="in" name="status" defaultValue="trial"><option value="trial">Trial</option><option value="active">Active</option></select></div>
        </div>
        <div className="note">The owner gets an email to set their password, then follows Get started. Shift hours and tracking can be changed in their Settings.</div>
      </>
    ),
    ok: 'Create tenant',
    onOk: async (v) => {
      const company = String(v.company || '').trim(), ownerName = String(v.ownerName || '').trim(), ownerEmail = String(v.ownerEmail || '').trim();
      if (!company || !ownerName || !/@/.test(ownerEmail)) { toast('Add the company, owner name and email', 'warn'); return false; }
      try {
        const r = await pfetch<{ id: string; invited: boolean }>('/api/platform/tenants', { method: 'POST', json: { company, ownerName, ownerEmail, plan: v.plan || null, seatLimit: v.seatLimit || null, status: v.status } });
        toast(r.invited ? `${company} created · invite sent to ${ownerEmail}` : `${company} created · email not sent (SMTP)`);
        setTimeout(() => router.push(`/platform/tenants/${r.id}`), 0);
      } catch (e: any) { toast(e.message, 'warn'); return false; }
    },
  });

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
        right={<>
          <button type="button" className="btn" onClick={exportCsv}><Icon name="download" size={14} />Export</button>
          {canCreate && <button type="button" className="btn p" onClick={create}><Icon name="plus" size={14} />Create tenant</button>}
        </>} />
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
              <thead><tr><th>Company</th><th>Plan</th><th>Seats</th><th>Online</th><th>Region</th><th>Status</th><th><span className="sr">Actions</span></th></tr></thead>
              <tbody>
                {list.map((t) => {
                  const used = t.usage?.seatsUsed;
                  return (
                    <tr key={t.id}>
                      <td>
                        <Link href={`/platform/tenants/${t.id}`} style={{ color: 'inherit' }}>
                          <Who name={t.name} detail={t.owner_email || 'No owner set'} />
                        </Link>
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
                      <td style={{ textAlign: 'right' }}>
                        <RowMenu label={`Actions for ${t.name}`} items={[
                          { label: 'Open tenant', onSelect: () => router.push(`/platform/tenants/${t.id}`) },
                          ...(canBilling ? [t.status === 'suspended'
                            ? { label: 'Resume tenant', onSelect: () => void actions.resume(t) }
                            : { label: 'Suspend…', danger: true, onSelect: () => actions.suspend(t) }] : []),
                        ]} />
                      </td>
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
