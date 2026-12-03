'use client';

// Support access (prototype Support desk → Access requests). Staff open a
// customer's workspace only after the customer approves, for a limited time;
// every step is in the platform audit and visible to the customer. Platform
// owners can use break-glass (read-only, 1 hour, customer told at once).

import { Suspense, useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { Card, Empty, Icon, Note, PageHead, Pill, useUI } from '@/components/ui';
import { fmtWhen, openSupportTab, pfetch } from '@/lib/platform/client';

type Req = {
  id: string; workspace_id: string; workspace_name: string; staff_name: string; reason: string; scope: 'read' | 'full';
  duration_min: number; status: string; break_glass: boolean; requested_at: string; decided_by_name: string | null;
  expires_at: string | null; ended_at: string | null; ended_by: string | null; opened_count: number;
};
type Tenant = { id: string; name: string; is_platform_home: boolean; status: string };
type Data = { requests: Req[]; canBreakGlass: boolean; durations: number[]; migrationNeeded?: boolean };

const human = (m: number) => (m >= 60 ? `${m / 60} hour${m === 60 ? '' : 's'}` : `${m} minutes`);
const state = (r: Req) => (r.status === 'approved' && r.expires_at && new Date(r.expires_at).getTime() <= Date.now() ? 'expired' : r.status);
const left = (iso: string | null) => { const m = iso ? Math.max(0, Math.round((new Date(iso).getTime() - Date.now()) / 60000)) : 0; return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m left` : `${m}m left`; };

function SupportPage() {
  const params = useSearchParams();
  const { modal, toast } = useUI();
  const [data, setData] = useState<Data | null>(null);
  const [tenants, setTenants] = useState<Tenant[]>([]);
  const [error, setError] = useState('');

  const load = useCallback(() => {
    pfetch<Data>('/api/platform/support').then(setData).catch((e) => setError(e.message));
  }, []);
  useEffect(() => {
    load();
    pfetch<{ tenants: Tenant[] }>('/api/platform/tenants').then((d) => setTenants(d.tenants.filter((t) => !t.is_platform_home))).catch(() => setTenants([]));
  }, [load]);

  const act = async (r: Req, action: 'open' | 'end' | 'cancel') => {
    try {
      const res = await pfetch<any>(`/api/platform/support/${r.id}`, { method: 'POST', json: { action } });
      if (action === 'open') { openSupportTab(res); toast(`Opened ${r.workspace_name} in a new tab`); }
      else toast(action === 'end' ? 'Access ended' : 'Request cancelled');
      load();
    } catch (e: any) { toast(e.message, 'warn'); load(); }
  };

  const request = (breakGlass = false) => {
    const pre = params.get('tenant') || '';
    modal({
      title: breakGlass ? 'Break-glass access' : 'Request access to a workspace',
      body: (
        <>
          <div className="fld"><label htmlFor="ra-t">Tenant</label>
            <select id="ra-t" className="in" name="workspaceId" defaultValue={pre}>
              <option value="" disabled>Pick a tenant</option>
              {tenants.map((t) => <option key={t.id} value={t.id}>{t.name}{t.status !== 'active' && t.status !== 'trial' ? ` (${t.status})` : ''}</option>)}
            </select>
          </div>
          <div className="fld"><label htmlFor="ra-w">{breakGlass ? 'Emergency reason (the customer sees this)' : 'Reason (the customer sees this)'}</label>
            <input id="ra-w" className="in" name="reason" placeholder={breakGlass ? 'e.g. SEV1: their agents are leaking data' : 'e.g. T-2041 black screenshots on Citrix'} />
          </div>
          {breakGlass ? (
            <Note>Opens read-only access for 1 hour right away and tells the customer’s admins and owner immediately.</Note>
          ) : (
            <div className="grid" style={{ gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <div className="fld"><label htmlFor="ra-d">For</label>
                <select id="ra-d" className="in" name="durationMin" defaultValue="120">{(data?.durations || [30, 60, 120, 240, 1440]).map((m) => <option key={m} value={m}>{human(m)}</option>)}</select>
              </div>
              <div className="fld"><label htmlFor="ra-s">Access</label>
                <select id="ra-s" className="in" name="scope" defaultValue="read"><option value="read">Read-only</option><option value="full">Full (can change settings)</option></select>
              </div>
            </div>
          )}
        </>
      ),
      ok: breakGlass ? 'Break glass' : 'Send to customer', danger: breakGlass,
      onOk: async (v) => {
        if (!v.workspaceId) { toast('Pick a tenant', 'warn'); return false; }
        if (String(v.reason || '').trim().length < 3) { toast('Add a reason the customer will see', 'warn'); return false; }
        try {
          await pfetch('/api/platform/support', { method: 'POST', json: { workspaceId: v.workspaceId, reason: v.reason, durationMin: Number(v.durationMin || 60), scope: v.scope, breakGlass } });
          toast(breakGlass ? 'Break-glass access is open' : 'Request sent to the customer');
          load();
        } catch (e: any) { toast(e.message, 'warn'); return false; }
      },
    });
  };

  if (error) return <Card pad><span role="alert">{error}</span></Card>;
  if (!data) return <Empty>Loading…</Empty>;
  const open = data.requests.filter((r) => ['pending', 'approved'].includes(state(r)));
  const past = data.requests.filter((r) => !['pending', 'approved'].includes(state(r)));

  const row = (r: Req) => {
    const st = state(r);
    return (
      <div className="li" key={r.id}>
        <span className="av" aria-hidden="true">{r.workspace_name.slice(0, 2).toUpperCase()}</span>
        <span style={{ flex: '1 1 240px' }}>
          <b style={{ fontWeight: 500 }}>{r.workspace_name}</b> · {r.scope === 'full' ? 'Full' : 'Read-only'} · {human(r.duration_min)}{r.break_glass ? ' · break-glass' : ''}
          <span className="note" style={{ display: 'block' }}>{r.staff_name}: {r.reason} · {fmtWhen(r.requested_at)}{r.decided_by_name ? ` · approved by ${r.decided_by_name}` : ''}{r.ended_by ? ` · ended by ${r.ended_by}` : ''}</span>
        </span>
        <Pill tone={st === 'approved' ? 'g' : st === 'pending' ? 'vv' : st === 'denied' ? 'r' : 'n'}>
          {st === 'approved' ? `Approved · ${left(r.expires_at)}` : st === 'pending' ? 'Waiting for customer' : st[0].toUpperCase() + st.slice(1)}
        </Pill>
        {st === 'approved' && <><button type="button" className="btn sm p" onClick={() => void act(r, 'open')}>Open workspace</button><button type="button" className="btn sm" onClick={() => void act(r, 'end')}>End access</button></>}
        {st === 'pending' && <button type="button" className="btn sm" onClick={() => void act(r, 'cancel')}>Cancel</button>}
      </div>
    );
  };

  return (
    <>
      <PageHead sub="Customer-approved access to a workspace, for a limited time" title="Support access"
        right={<>
          {data.canBreakGlass && <button type="button" className="btn d" onClick={() => request(true)}>Break glass</button>}
          <button type="button" className="btn p" onClick={() => request(false)}><Icon name="plus" size={14} />Request access</button>
        </>} />
      {data.migrationNeeded && <Card pad><span role="alert">Apply migrations/20261226_support_access.sql to use support access.</span></Card>}
      <section className="aicard row" style={{ gap: 12 }}>
        <Icon name="lock" size={16} color="#C9B8FF" />
        <span style={{ flex: 1, minWidth: 240, fontSize: 13.5 }}>Staff can open a customer’s workspace only after the customer approves, for a limited time. Every step is in the platform audit and shown to the customer. Read-only sessions can’t change anything.</span>
      </section>
      <Card title="Open requests" right={<span className="note">{open.length}</span>}>
        {open.length ? <div className="list">{open.map(row)}</div> : <Empty>No open requests.</Empty>}
      </Card>
      <Card title="History">
        {past.length ? <div className="list">{past.map(row)}</div> : <Empty>Nothing yet.</Empty>}
      </Card>
    </>
  );
}

export default function Page() {
  return <Suspense fallback={null}><SupportPage /></Suspense>;
}
