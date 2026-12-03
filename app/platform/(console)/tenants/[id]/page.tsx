'use client';

// Tenant detail (prototype pTenant): name, plan and seats (set by hand until
// billing exists), trial/active/suspended (enforced: users and agents of a
// suspended tenant are refused), features (enforced), retention, desktop agent
// update ring, usage, this tenant's platform audit, and Close tenant.

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { Card, Empty, Kpis, Note, PageHead, Switch, useUI } from '@/components/ui';
import { TenantStatus, regionLabel, type Tenant } from '@/components/platform/tenant-ui';
import { fmtWhen, pfetch } from '@/lib/platform/client';

type Detail = Tenant & { activity: Array<{ id: string; at: string; actor_label: string; action: string }> };
type Data = { tenant: Detail; plans: string[]; features: Array<{ key: keyof Tenant; label: string; hint: string }>; can: { billing: boolean; features: boolean } };

const RETENTION = [7, 14, 30, 60, 90, 180, 365];
const dateInput = (iso: string | null) => (iso ? new Date(iso).toISOString().slice(0, 10) : new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10));

export default function TenantPage() {
  const { id } = useParams<{ id: string }>();
  const { modal, toast } = useUI();
  const router = useRouter();
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(() => {
    pfetch<Data>(`/api/platform/tenants/${id}`).then(setData).catch((e) => setError(e.message));
  }, [id]);
  useEffect(load, [load]);

  const patch = async (body: Record<string, unknown>, done: string) => {
    try { await pfetch(`/api/platform/tenants/${id}`, { method: 'PATCH', json: body }); toast(done); load(); return true; }
    catch (e: any) { toast(e.message, 'warn'); load(); return false; }
  };

  if (error) return <><BackLink /><Card pad><span role="alert">{error}</span></Card></>;
  if (!data) return <Empty>Loading…</Empty>;
  const t = data.tenant;
  const u = t.usage;

  const rename = () => modal({
    title: `Rename ${t.name}`,
    body: (
      <>
        <div className="fld"><label htmlFor="tn-n">Company name</label><input id="tn-n" className="in" name="name" defaultValue={t.name} autoFocus /></div>
        <Note>Everyone in the company sees this name. Their owner can also change it in Settings.</Note>
      </>
    ),
    ok: 'Save name',
    onOk: async (v) => { const ok = await patch({ name: String(v.name || '') }, 'Name saved'); return ok ? undefined : false; },
  });

  const editPlan = () => modal({
    title: `Plan and seats for ${t.name}`,
    body: (
      <>
        <div className="fld"><label htmlFor="tp-p">Plan</label>
          <select id="tp-p" className="in" name="plan" defaultValue={t.plan || ''}>
            <option value="">Not set</option>
            {data.plans.map((p) => <option key={p} value={p}>{p}</option>)}
          </select>
        </div>
        <div className="fld"><label htmlFor="tp-s">Seat limit</label>
          <input id="tp-s" className="in" name="seatLimit" type="number" min={0} defaultValue={t.seat_limit ?? ''} placeholder="No limit" />
        </div>
        {t.status !== 'suspended' && (
          <>
            <div className="fld"><label htmlFor="tp-st">Status</label>
              <select id="tp-st" className="in" name="status" defaultValue={t.status}>
                <option value="active">Active</option>
                <option value="trial">Trial</option>
              </select>
            </div>
            <div className="fld"><label htmlFor="tp-te">Trial ends (only for Trial)</label>
              <input id="tp-te" className="in" name="trialEndsAt" type="date" defaultValue={dateInput(t.trial_ends_at)} />
            </div>
          </>
        )}
        <Note>Prices and payments aren’t set up yet, so this only records the plan. Nothing is charged.</Note>
      </>
    ),
    ok: 'Save',
    onOk: async (v) => {
      const ok = await patch({ plan: v.plan || null, seatLimit: v.seatLimit === '' ? null : v.seatLimit, status: v.status || t.status, trialEndsAt: v.trialEndsAt ? `${v.trialEndsAt}T23:59:59Z` : null }, 'Plan saved');
      return ok ? undefined : false;
    },
  });

  const suspend = () => modal({
    title: `Suspend ${t.name}?`,
    body: (
      <>
        <p className="sub" style={{ margin: 0 }}>Nobody in {t.name} can sign in or use Shiftora, and their desktop apps pause capture within about a minute. Their data is kept. Resume the tenant to undo this.</p>
        <div className="fld"><label htmlFor="ts-r">Reason (shown in the platform audit)</label><input id="ts-r" className="in" name="reason" placeholder="e.g. Unpaid since October" /></div>
      </>
    ),
    ok: 'Suspend', danger: true,
    onOk: async (v) => {
      if (!String(v.reason || '').trim()) { toast('Add a reason', 'warn'); return false; }
      await patch({ action: 'suspend', reason: v.reason }, `${t.name} is suspended`);
    },
  });

  const closeTenant = () => modal({
    title: `Close ${t.name}?`,
    body: (
      <>
        <p className="sub" style={{ margin: 0 }}>Everyone in {t.name} loses access and their desktop apps stop. The tenant leaves the list. Its data is kept for platform engineering, so a mistake can still be undone.</p>
        <div className="fld"><label htmlFor="tc-c">Type <b>{t.name}</b> to confirm</label><input id="tc-c" className="in" name="confirm" autoComplete="off" /></div>
      </>
    ),
    ok: 'Close tenant', danger: true,
    onOk: async (v) => {
      if (String(v.confirm || '').trim() !== t.name) { toast('The name doesn’t match', 'warn'); return false; }
      try { await pfetch(`/api/platform/tenants/${id}`, { method: 'DELETE', json: { confirm: v.confirm } }); toast(`${t.name} is closed`); setTimeout(() => router.push('/platform/tenants'), 0); }
      catch (e: any) { toast(e.message, 'warn'); return false; }
    },
  });

  return (
    <>
      <BackLink />
      <PageHead
        sub={`${regionLabel(t.region)} · created ${fmtWhen(t.created_at).split(',').slice(0, 2).join(',')} · owner ${t.owner_email || 'not set'}`}
        title={t.name}
        right={(
          <>
            <TenantStatus t={t} />
            {data.can.billing && <button type="button" className="btn" onClick={rename}>Rename</button>}
            {data.can.billing && (t.status === 'suspended'
              ? <button type="button" className="btn p" onClick={() => void patch({ action: 'resume' }, `${t.name} is active again`)}>Resume tenant</button>
              : !t.is_platform_home && <button type="button" className="btn d" onClick={suspend}>Suspend</button>)}
            {!t.is_platform_home && <Link className="btn" href={`/platform/support?tenant=${t.id}`}>Support access</Link>}
            {data.can.billing && !t.is_platform_home && <button type="button" className="btn d" onClick={closeTenant}>Close tenant</button>}
          </>
        )} />

      {t.status === 'suspended' && (
        <Card pad style={{ borderColor: '#4A2A2E' }}>
          <b>Suspended {fmtWhen(t.suspended_at)}</b><div className="sub">{t.suspended_reason}</div>
        </Card>
      )}

      <Kpis items={[
        { label: 'Seats', value: u?.seatsUsed != null ? <>{u.seatsUsed}<span style={{ fontSize: 15, color: 'var(--mute)' }}>{t.seat_limit != null ? `/${t.seat_limit}` : ''}</span></> : '—',
          delta: data.can.billing ? <button type="button" className="btn sm" onClick={editPlan}>Change seats</button> : (t.seat_limit == null ? 'No limit' : undefined) },
        { label: 'Plan', value: t.plan || 'Not set', delta: data.can.billing ? <button type="button" className="btn sm" onClick={editPlan}>Change plan</button> : undefined },
        { label: 'Agents online', value: u?.agentsOnline ?? '—', delta: u?.devices != null ? `${u.devices} devices` : undefined },
        { label: 'Slug', value: <span className="mono" style={{ fontSize: 18 }}>{t.slug || '—'}</span> },
      ]} />

      <div className="grid">
        <Card pad className="span2">
          <h2>Features for this tenant</h2>
          <p className="note" style={{ margin: '4px 0 6px' }}>Takes effect within a minute: switched-off features are refused by the server and the desktop app stops using them.</p>
          {data.features.map((f, i) => (
            <div key={String(f.key)} className="row" style={{ flexWrap: 'nowrap', padding: '12px 0', borderTop: i ? '1px solid #1F2530' : undefined }}>
              <div style={{ flex: 1 }}><div style={{ fontWeight: 500 }}>{f.label}</div><div className="note">{f.hint}</div></div>
              <Switch on={t[f.key] !== false} label={f.label} disabled={!data.can.features}
                onChange={(v) => void patch({ features: { [f.key]: v } }, `${f.label} ${v ? 'on' : 'off'} for ${t.name}`)} />
            </div>
          ))}
          <div className="row" style={{ flexWrap: 'nowrap', padding: '12px 0', borderTop: '1px solid #1F2530' }}>
            <div style={{ flex: 1 }}><div style={{ fontWeight: 500 }}>Screenshot retention</div><div className="note">Older captures are deleted automatically.</div></div>
            <label htmlFor="tr-d" className="sr">Screenshot retention</label>
            <select id="tr-d" className="in" style={{ height: 34 }} disabled={!data.can.features} value={t.screenshot_retention_days ?? ''}
              onChange={(e) => void patch({ retentionDays: e.target.value === '' ? null : Number(e.target.value) }, 'Retention saved')}>
              <option value="">Default (14 days)</option>
              {RETENTION.map((d) => <option key={d} value={d}>{d} days</option>)}
            </select>
          </div>
          <div className="row" style={{ flexWrap: 'nowrap', padding: '12px 0', borderTop: '1px solid #1F2530' }}>
            <div style={{ flex: 1 }}><div style={{ fontWeight: 500 }}>Desktop app updates</div><div className="note">Early gets every release at once; Stable waits for the version set in Platform settings; Paused gets none.</div></div>
            <label htmlFor="tu-r" className="sr">Desktop app update ring</label>
            <select id="tu-r" className="in" style={{ height: 34 }} disabled={!data.can.features} value={t.update_ring || 'stable'}
              onChange={(e) => void patch({ updateRing: e.target.value }, `Update ring: ${e.target.value}`)}>
              <option value="early">Early</option><option value="stable">Stable</option><option value="paused">Paused</option>
            </select>
          </div>
        </Card>

        <Card pad style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <h2>Usage this month</h2>
          {u ? (
            [['People with access', u.seatsUsed], ['Devices', u.devices], ['Screenshots', u.screenshotsThisMonth?.toLocaleString()], ['Last agent check-in', fmtWhen(u.lastActivity)]].map(([l, v]) => (
              <div key={String(l)} className="row" style={{ justifyContent: 'space-between' }}><span className="sub">{l}</span><b className="mono" style={{ fontWeight: 500 }}>{v ?? '—'}</b></div>
            ))
          ) : <Note>Usage couldn’t be read right now.</Note>}
          <div style={{ borderTop: '1px solid #1F2530', paddingTop: 12 }}>
            <div className="note">Activity</div>
            {t.activity.length ? t.activity.map((a) => (
              <div key={a.id} style={{ fontSize: 12.5, marginTop: 8 }}>{a.action}<div className="note">{a.actor_label} · {fmtWhen(a.at)}</div></div>
            )) : <div className="note" style={{ marginTop: 8 }}>No platform activity yet.</div>}
          </div>
        </Card>
      </div>
    </>
  );
}

function BackLink() {
  return <div className="row"><Link className="btn sm gh" href="/platform/tenants">← All tenants</Link></div>;
}
