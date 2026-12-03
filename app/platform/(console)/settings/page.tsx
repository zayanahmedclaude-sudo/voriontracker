'use client';

// Platform settings (prototype pPSet): General, Signup & trials, Maintenance mode.
// Switches save at once; text fields save with the tab's Save button.
// Only a Platform owner can change anything; everyone else sees read-only.

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Card, Chips, Empty, Note, PageHead, Pill, Switch, useUI } from '@/components/ui';
import { fmtWhen, pfetch } from '@/lib/platform/client';

type Settings = {
  product_name: string; support_email: string | null; default_region: string; default_plan: string | null;
  signup_enabled: boolean; approve_new_workspaces: boolean; require_work_email: boolean; blocked_email_domains: string[];
  trial_days: number; maintenance_mode: boolean; maintenance_message: string; staff_ip_allow: string[];
  min_agent_version: string | null; stable_agent_version: string | null; updated_at: string; updated_by_name: string | null;
};
type Signup = { id: string; company_name: string; owner_name: string; owner_email: string; seats_requested: number | null; region: string | null; created_at: string };
type Data = { settings: Settings; signups: Signup[]; plans: string[]; canEdit: boolean; yourIp: string | null };
type Tab = 'General' | 'Signup & trials' | 'Maintenance mode';

const line = (i: number) => ({ flexWrap: 'nowrap' as const, padding: '11px 0', borderTop: i ? '1px solid #1F2530' : undefined });

export default function PlatformSettingsPage() {
  const { toast, modal } = useUI();
  const [data, setData] = useState<Data | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [tab, setTab] = useState<Tab>('General');
  const [busy, setBusy] = useState(false);

  const fill = (d: Data) => {
    setData(d);
    const s = d.settings;
    setDraft({
      product_name: s.product_name, support_email: s.support_email || '', default_region: s.default_region,
      default_plan: s.default_plan || '', staff_ip_allow: s.staff_ip_allow.join('\n'), min_agent_version: s.min_agent_version || '', stable_agent_version: s.stable_agent_version || '',
      blocked_email_domains: s.blocked_email_domains.join(', '), trial_days: String(s.trial_days), maintenance_message: s.maintenance_message,
    });
  };
  const load = useCallback(() => { pfetch<Data>('/api/platform/settings').then(fill).catch((e) => setError(e.message)); }, []);
  useEffect(load, [load]);

  const save = async (patch: Record<string, unknown>, done = 'Saved') => {
    setBusy(true);
    try { await pfetch('/api/platform/settings', { method: 'PATCH', json: patch }); toast(done); load(); return true; }
    catch (e: any) { toast(e.message, 'warn'); return false; } finally { setBusy(false); }
  };
  const saveFields = (keys: string[]) => save(Object.fromEntries(keys.map((k) => [k, k === 'trial_days' ? Number(draft[k]) : draft[k]])));

  if (error) return <Card pad><span role="alert">{error}</span></Card>;
  if (!data) return <Empty>Loading settings…</Empty>;
  const s = data.settings;
  const ro = !data.canEdit;
  const input = (k: string, label: string, props: Record<string, unknown> = {}) => (
    <div className="fld">
      <label htmlFor={`ps-${k}`}>{label}</label>
      <input id={`ps-${k}`} className="in" value={draft[k] ?? ''} disabled={ro} onChange={(e) => setDraft({ ...draft, [k]: e.target.value })} {...props} />
    </div>
  );
  const saveBtn = (keys: string[]) => !ro && (
    <button type="button" className="btn p" style={{ alignSelf: 'flex-start' }} disabled={busy} onClick={() => void saveFields(keys)}>{busy ? 'Saving…' : 'Save changes'}</button>
  );
  const sw = (k: keyof Settings, label: string, hint?: ReactNode, i = 0, disabled = false) => (
    <div className="row" style={line(i)}>
      <span style={{ flex: 1 }}><span style={{ fontWeight: 500 }}>{label}</span>{hint && <span className="note" style={{ display: 'block' }}>{hint}</span>}</span>
      <Switch on={!!s[k]} label={label} disabled={ro || disabled} onChange={(v) => void save({ [k]: v }, `${label}: ${v ? 'on' : 'off'}`)} />
    </div>
  );

  const approve = async (g: Signup) => {
    try {
      const r = await pfetch<{ workspaceId: string; emailed: boolean }>(`/api/platform/signups/${g.id}`, { method: 'POST', json: { action: 'approve' } });
      toast(`${g.company_name} is ready${r.emailed ? ' · owner emailed' : ''}`);
      load();
    } catch (e: any) { toast(e.message, 'warn'); load(); }
  };

  const decline = (g: Signup) => modal({
    title: `Decline ${g.company_name}?`,
    body: <div className="fld"><label htmlFor="sd-n">Note (optional, kept in the platform audit)</label><input id="sd-n" className="in" name="note" /></div>,
    ok: 'Decline', danger: true,
    onOk: async (v) => {
      try { await pfetch(`/api/platform/signups/${g.id}`, { method: 'POST', json: { action: 'decline', note: v.note } }); toast(`Declined ${g.company_name}`); load(); }
      catch (e: any) { toast(e.message, 'warn'); return false; }
    },
  });

  let body: ReactNode = null;
  if (tab === 'General') {
    body = (
      <Card pad style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(240px,1fr))', gap: 12 }}>
          {input('product_name', 'Product name')}
          {input('support_email', 'Support email', { type: 'email', placeholder: 'support@yourcompany.com' })}
          {input('default_region', 'Default region for new tenants')}
          <div className="fld">
            <label htmlFor="ps-plan">Default plan for new tenants</label>
            <select id="ps-plan" className="in" disabled={ro} value={draft.default_plan} onChange={(e) => setDraft({ ...draft, default_plan: e.target.value })}>
              <option value="">Not set</option>
              {data.plans.map((p) => <option key={p} value={p}>{p}</option>)}
            </select>
          </div>
          {input('min_agent_version', 'Minimum desktop app version', { placeholder: 'e.g. 1.2.0', className: 'in mono' })}
          {input('stable_agent_version', 'Stable desktop app version (the Stable update ring gets releases up to this one; empty = every release)', { placeholder: 'e.g. 2.1.0', className: 'in mono' })}
        </div>
        <div className="fld">
          <label htmlFor="ps-ip">Staff console only from these IP ranges (one per line; empty = any network)</label>
          <textarea id="ps-ip" className="in mono" rows={3} disabled={ro} value={draft.staff_ip_allow} placeholder="203.0.113.0/24"
            onChange={(e) => setDraft({ ...draft, staff_ip_allow: e.target.value })} />
          <Note>Your address right now: <span className="mono">{data.yourIp || 'unknown'}</span>. A list that leaves it out can’t be saved.</Note>
        </div>
        <Note>Desktop apps older than the minimum version are asked to update and stop sending data until they do.</Note>
        {saveBtn(['product_name', 'support_email', 'default_region', 'default_plan', 'min_agent_version', 'stable_agent_version', 'staff_ip_allow'])}
      </Card>
    );
  } else if (tab === 'Signup & trials') {
    body = (
      <>
        <Card pad>
          {sw('signup_enabled', 'Anyone can sign up from the website', 'Shows “Start a free trial” on the sign-in page (/signup). Turn on only after migration 20261223, so each new company gets its own settings.', 0)}
          {sw('require_work_email', 'Require a work email address', undefined, 1)}
          {sw('approve_new_workspaces', 'Approve each new workspace by hand', undefined, 2)}
          <div className="row" style={line(3)}>
            <span style={{ flex: 1, fontWeight: 500 }}>Trial length</span>
            <label className="sr" htmlFor="ps-t">Trial length</label>
            <select id="ps-t" className="in" style={{ height: 34 }} disabled={ro} value={String(s.trial_days)}
              onChange={(e) => void save({ trial_days: Number(e.target.value) }, `Trial length: ${e.target.value} days`)}>
              {[...new Set([7, 14, 30, s.trial_days])].sort((a, b) => a - b).map((o) => <option key={o} value={o}>{o} days</option>)}
            </select>
          </div>
          <div className="fld" style={{ borderTop: '1px solid #1F2530', paddingTop: 11 }}>
            <label htmlFor="ps-b">Blocked email domains</label>
            <input id="ps-b" className="in mono" disabled={ro} value={draft.blocked_email_domains} onChange={(e) => setDraft({ ...draft, blocked_email_domains: e.target.value })} />
          </div>
          <div style={{ marginTop: 12 }}>{saveBtn(['blocked_email_domains'])}</div>
        </Card>
        {s.approve_new_workspaces && (
          <Card title="Waiting for approval" right={<span className="note">{data.signups.length}</span>}>
            {data.signups.length ? (
              <div className="list">
                {data.signups.map((g) => (
                  <div className="li" key={g.id}>
                    <span style={{ flex: '1 1 220px' }}><b style={{ fontWeight: 500 }}>{g.company_name}</b>
                      <span className="note" style={{ display: 'block' }}>{g.owner_email} · {g.seats_requested ?? '?'} seats · {g.region || 'default region'} · {fmtWhen(g.created_at)}</span></span>
                    <button type="button" className="btn sm p" onClick={() => void approve(g)}>Approve</button>
                    <button type="button" className="btn sm" onClick={() => decline(g)}>Decline</button>
                  </div>
                ))}
              </div>
            ) : <Empty>No signups waiting.</Empty>}
          </Card>
        )}
      </>
    );
  } else {
    body = (
      <Card pad style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {sw('maintenance_mode', 'Maintenance mode', 'Makes the web app read-only for every tenant. Desktop apps keep recording and sync afterwards.')}
        <div className="fld">
          <label htmlFor="ps-mm">Message shown to customers</label>
          <textarea id="ps-mm" className="in" rows={3} disabled={ro} value={draft.maintenance_message} onChange={(e) => setDraft({ ...draft, maintenance_message: e.target.value })} />
        </div>
        <Note>While it’s on, every tenant sees this message, the web app is read-only, and desktop apps keep recording and sync when it ends. It takes up to a minute to reach everyone.</Note>
        {saveBtn(['maintenance_message'])}
      </Card>
    );
  }

  return (
    <>
      <PageHead sub="How the whole platform behaves" title="Platform settings"
        right={(
          <>
            {s.maintenance_mode && <Pill tone="a">Maintenance mode on</Pill>}
            {ro && <Pill tone="n">Read-only: owners change these</Pill>}
          </>
        )} />
      <Chips<Tab> value={tab} onChange={setTab} options={[['General', undefined], ['Signup & trials', s.approve_new_workspaces ? data.signups.length : undefined], ['Maintenance mode', undefined]]} />
      {body}
      <Note>Last changed {fmtWhen(s.updated_at)}{s.updated_by_name ? ` by ${s.updated_by_name}` : ''}.</Note>
    </>
  );
}
