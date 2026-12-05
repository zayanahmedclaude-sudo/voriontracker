'use client';

// Settings (prototype pWorkspace + the Security page's SSO and access rules),
// on /api/settings. Billing arrives with the platform phase.

import { Suspense, useCallback, useEffect, useState, type ReactNode } from 'react';
import { SupportAccessCard } from '@/components/SupportAccessCard';
import { useRouter, useSearchParams } from 'next/navigation';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore } from '@/store/auth';
import { Chips, Icon, Switch, useUI } from '@/components/ui';
import { useAccess } from '@/lib/useAccess';
import { useTimeDisplay } from '@/lib/useTimeDisplay';
import WorkingHoursFlow, { reportDayText } from '@/components/WorkingHoursFlow';
import { DAY_SHORT, zoneLabel } from '@/lib/working-hours';
import AiToolsSettings from '@/components/AiToolsSettings';
import WebLoginAccess, { type WebLogin } from '@/components/WebLoginAccess';

type Integ = { connected: boolean; channel: string | null; events: string | null; connectedAt: string | null; target: string } | null;
type S = {
  companyName: string | null; timezone: string; shiftStart: string; shiftEnd: string; workDays: number[];
  screenshotIntervalSec: number; blurScreenshots: boolean; idleAfterSec: number; privacyPageEnabled: boolean;
  requireSso: boolean; require2fa: boolean; sessionTimeoutMin: number; migrated: boolean; updatedAt: string | null;
  sso: { issuer: string; clientId: string; label: string; domains: string[]; hasSecret: boolean };
  integrations: Record<string, Integ>; ssoCallbackUrl: string; canEditSecurity: boolean;
  webLogin?: WebLogin;
};
type Tab = 'General' | 'Tracking' | 'Integrations' | 'Security';

const INTERVALS: Array<[number, string]> = [[5, '5 seconds'], [30, '30 seconds'], [60, '1 minute'], [120, '2 minutes'], [300, '5 minutes'], [600, '10 minutes'], [900, '15 minutes']];
const IDLE: Array<[number, string]> = [[30, '30 seconds'], [60, '1 minute'], [120, '2 minutes'], [300, '5 minutes'], [600, '10 minutes'], [900, '15 minutes'], [1800, '30 minutes']];
const TIMEOUTS: Array<[number, string]> = [[15, '15 minutes'], [30, '30 minutes'], [60, '1 hour'], [480, '8 hours'], [1440, '24 hours'], [10080, '7 days']];
const withCurrent = <T extends number | string>(list: Array<[T, string]>, v: T, label: (v: T) => string) => list.some(([x]) => x === v) ? list : [...list, [v, label(v)] as [T, string]];

function Row({ label, desc, children }: { label: string; desc: string; children: ReactNode }) {
  return (
    <div className="row" style={{ flexWrap: 'nowrap', padding: '14px 0', borderTop: '1px solid var(--line)' }}>
      <div style={{ flex: 1 }}><div style={{ fontWeight: 500 }}>{label}</div><div className="note">{desc}</div></div>
      {children}
    </div>
  );
}

function SettingsPage() {
  const { token } = useAuthStore();
  const router = useRouter();
  const params = useSearchParams();
  const { modal, toast } = useUI();
  const { access, refresh: refreshAccess } = useAccess();
  const td = useTimeDisplay();
  const [flowOpen, setFlowOpen] = useState(params.get('flow') === 'working-hours');
  const [templateCount, setTemplateCount] = useState<number | null>(null);
  const [tab, setTab] = useState<Tab>((['General', 'Tracking', 'Integrations', 'Security'] as Tab[]).find((t) => t === params.get('tab')) || 'General');
  const [s, setS] = useState<S | null>(null);
  const [error, setError] = useState('');
  const [name, setName] = useState('');

  const load = useCallback(async () => {
    if (!token) return;
    try { const d = await apiFetch<S>('/api/settings', { token, expect: 'json' }); setS(d); setName(d.companyName || ''); setError(''); }
    catch (e: any) { setError(e?.message || 'Couldn’t load settings'); }
  }, [token]);
  useEffect(() => { void load(); }, [load]);

  // Shift count for the Working hours summary (not shown if this role can't read it).
  const loadTemplates = useCallback(async () => {
    if (!token) return;
    try {
      const d = await apiFetch<{ migrated: boolean; templates?: Array<{ archived: boolean }> }>('/api/working-hours', { token, expect: 'json' });
      setTemplateCount(d.migrated && d.templates ? d.templates.filter((t) => !t.archived).length : null);
    } catch { setTemplateCount(null); }
  }, [token]);
  useEffect(() => { void loadTemplates(); }, [loadTemplates]);

  const put = async (body: Record<string, unknown>, msg?: string) => {
    if (!token) return false;
    try {
      const d = await apiFetch<S>('/api/settings', { token, method: 'PUT', body: JSON.stringify(body), expect: 'json' });
      setS((cur) => (cur ? { ...cur, ...d } : d));
      if (msg) toast(msg);
      void refreshAccess();
      return true;
    } catch (e: any) { toast(e?.message || 'Couldn’t save', 'warn'); return false; }
  };

  // Saves once per change, whether the field loses focus or Enter is pressed.
  const saveName = () => { if (s && name.trim() !== (s.companyName || '')) void put({ companyName: name }, 'Company name saved'); };

  const locked = !s?.migrated;
  const secLocked = locked || !s?.canEditSecurity;
  const select = <T extends number | string>(id: string, list: Array<[T, string]>, value: T, onChange: (v: T) => void, disabled = locked) => (
    <>
      <label className="sr" htmlFor={id}>{id}</label>
      <select id={id} className="in" style={{ height: 36, maxWidth: 240 }} value={String(value)} disabled={disabled}
        onChange={(e) => { const raw = e.target.value; onChange((typeof value === 'number' ? Number(raw) : raw) as T); }}>
        {list.map(([v, l]) => <option key={String(v)} value={String(v)}>{l}</option>)}
      </select>
    </>
  );

  const connect = (kind: 'slack' | 'teams' | 'webhook') => modal({
    title: kind === 'slack' ? 'Connect Slack' : kind === 'teams' ? 'Connect Microsoft Teams' : 'Add a webhook',
    body: (
      <>
        <div className="fld">
          <label htmlFor="in-u">{kind === 'webhook' ? 'Endpoint URL' : 'Incoming webhook URL'}</label>
          <input id="in-u" className="in mono" name="url" placeholder={kind === 'slack' ? 'https://hooks.slack.com/services/…' : kind === 'teams' ? 'https://…webhook.office.com/…' : 'https://example.com/hourkeepr-events'} />
        </div>
        {kind === 'slack' && <div className="fld"><label htmlFor="in-c">Channel name (for your reference)</label><input id="in-c" className="in" name="channel" placeholder="#ops-alerts" /></div>}
        {kind === 'webhook' && <div className="fld"><label htmlFor="in-e">Events</label><select id="in-e" className="in" name="events"><option value="all">All events</option><option value="incidents">Incidents only</option></select></div>}
        <div className="note">{kind === 'webhook' ? 'We POST JSON to this URL.' : `Create an incoming webhook in ${kind === 'slack' ? 'Slack' : 'Teams'} and paste its URL. Alerts and access requests are posted there.`}</div>
      </>
    ),
    ok: 'Connect',
    onOk: async (v) => {
      if (!String(v.url || '').startsWith('https://')) { toast('Use an https:// URL', 'warn'); return false; }
      return put({ integration: kind, url: v.url, channel: v.channel, events: v.events }, `${kind === 'slack' ? 'Slack' : kind === 'teams' ? 'Microsoft Teams' : 'Webhook'} connected`);
    },
  });

  const ssoSetup = () => s && modal({
    title: 'Single sign-on (OpenID Connect)',
    body: (
      <>
        <div className="fld"><label htmlFor="ss-i">Issuer URL</label><input id="ss-i" className="in mono" name="issuer" defaultValue={s.sso.issuer} placeholder="https://login.microsoftonline.com/<tenant>/v2.0" /></div>
        <div className="fld"><label htmlFor="ss-c">Client ID</label><input id="ss-c" className="in mono" name="clientId" defaultValue={s.sso.clientId} /></div>
        <div className="fld"><label htmlFor="ss-s">Client secret{s.sso.hasSecret ? ' (leave empty to keep the saved one)' : ''}</label><input id="ss-s" className="in mono" name="clientSecret" type="password" autoComplete="off" /></div>
        <div className="fld"><label htmlFor="ss-l">Button label</label><input id="ss-l" className="in" name="label" defaultValue={s.sso.label} placeholder="e.g. Microsoft" /></div>
        <div className="fld"><label htmlFor="ss-d">Allowed email domains (comma separated, optional)</label><input id="ss-d" className="in" name="domains" defaultValue={s.sso.domains.join(', ')} placeholder="company.com" /></div>
        <div className="fld">
          <span style={{ fontSize: 12.5, color: 'var(--ink2)', fontWeight: 500 }}>Redirect URI to add in your identity provider</span>
          <div className="row" style={{ flexWrap: 'nowrap', background: 'var(--bg)', border: '1px solid var(--line)', borderRadius: 10, padding: '10px 10px 10px 14px' }}>
            <code className="mono" style={{ flex: 1, fontSize: 12, overflowX: 'auto', whiteSpace: 'nowrap' }}>{s.ssoCallbackUrl}</code>
            <button type="button" className="btn sm" onClick={() => void navigator.clipboard.writeText(s.ssoCallbackUrl).then(() => toast('Copied to clipboard'))}><Icon name="copy" size={13} />Copy</button>
          </div>
        </div>
        <div className="note">Only people who already have an account can sign in with SSO. We check the provider can be reached before saving.</div>
      </>
    ),
    ok: 'Save and test',
    onOk: async (v) => {
      if (!v.issuer || !v.clientId) { toast('Add the issuer URL and client ID', 'warn'); return false; }
      return put({ sso: { issuer: v.issuer, clientId: v.clientId, clientSecret: v.clientSecret || undefined, label: v.label, domains: v.domains } }, 'Single sign-on saved');
    },
  });

  const integ = (k: 'slack' | 'teams' | 'webhook', label: string, desc: string) => {
    const i = s?.integrations?.[k];
    return (
      <article key={k} className="card pad" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <b className="disp" style={{ fontSize: 15 }}>{label}</b>
          {i?.connected ? <span className="pill g">Connected</span> : <span className="pill n">Not connected</span>}
        </div>
        <span className="sub">{desc}{i?.connected ? ` · ${i.channel || i.target}` : ''}</span>
        <div className="row">
          {i?.connected ? (
            <>
              <button type="button" className="btn sm" disabled={locked} onClick={() => void put({ integration: k, test: true }, 'Test message sent')}>Send test</button>
              <button type="button" className="btn sm d" disabled={locked} onClick={() => void put({ integration: k, remove: true }, `${label} disconnected`)}>Disconnect</button>
            </>
          ) : <button type="button" className="btn sm p" disabled={locked} onClick={() => connect(k)}>Connect</button>}
        </div>
      </article>
    );
  };

  return (
    <>
      <div className="ph">
        <div><div className="sub">{s?.companyName || 'Your company'} · company settings</div><h1>Settings</h1></div>
      </div>

      <Chips value={tab} onChange={setTab} options={[['General', undefined], ['Tracking', undefined], ['Integrations', undefined], ['Security', undefined]] as const} />

      {s && !s.migrated && (
        <div className="card row" style={{ gap: 12, padding: '12px 16px', borderColor: 'var(--warning)', background: 'var(--warning-soft)' }}>
          <Icon name="alert" size={18} color="var(--warning)" />
          <span style={{ flex: 1, fontSize: 13.5 }}>Saving settings needs the database update in <span className="mono">migrations/20261203_roles_settings_security.sql</span>. You’re seeing the current built-in values.</span>
        </div>
      )}
      {error && <div className="card empty" style={{ color: 'var(--danger)' }}>{error}</div>}
      {!s && !error && <div className="card empty">Loading…</div>}

      {s && tab === 'General' && flowOpen && (
        <WorkingHoursFlow onClose={() => setFlowOpen(false)} onDone={() => { void load(); void loadTemplates(); }} />
      )}

      {s && tab === 'General' && (
        <section className="card pad">
          <Row label="Company name" desc="Shown in the sidebar and on reports">
            <label className="sr" htmlFor="ws-name">Company name</label>
            <input id="ws-name" className="in" style={{ width: 240 }} value={name} disabled={locked} onChange={(e) => setName(e.target.value)}
              onBlur={saveName}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); saveName(); } }} />
          </Row>
          <Row label="Working hours" desc="Company time zone, report day, work days and shifts">
            <button type="button" className="btn sm p" disabled={locked || flowOpen} onClick={() => setFlowOpen(true)}>Edit working hours</button>
          </Row>
          <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%,200px),1fr))', gap: 10, paddingBottom: 4 }}>
            <div><div className="note">Company zone</div><div className="sub" style={{ color: 'var(--ink)' }}>{zoneLabel(s.timezone)}</div></div>
            <div><div className="note">Report day</div><div className="sub" style={{ color: 'var(--ink)' }}>{reportDayText(s.shiftStart, s.shiftEnd, s.timezone, !!access?.settings.clock24h)}</div></div>
            <div><div className="note">Work days</div><div className="sub" style={{ color: 'var(--ink)' }}>{[1, 2, 3, 4, 5, 6, 0].filter((d) => s.workDays.includes(d)).map((d) => DAY_SHORT[d]).join(', ') || 'None'}</div></div>
            <div><div className="note">Shifts</div><div className="sub" style={{ color: 'var(--ink)' }}>{templateCount == null ? '—' : templateCount === 0 ? 'None yet' : `${templateCount} shift${templateCount === 1 ? '' : 's'}`}</div></div>
            <div><div className="note">Last set</div><div className="sub" style={{ color: 'var(--ink)' }}>{access?.settings.workingHoursSetAt ? td.date(access.settings.workingHoursSetAt) : 'Not set up yet'}</div></div>
          </div>
        </section>
      )}

      {s && tab === 'Tracking' && (
        <section className="card pad">
          <Row label="Screenshot interval" desc="How often the agent captures the screen (agent 1.3 or later)">
            {select('interval', withCurrent(INTERVALS, s.screenshotIntervalSec, (v) => `${v} seconds`), s.screenshotIntervalSec, (v) => void put({ screenshotIntervalSec: v }, 'Screenshot interval saved'))}
          </Row>
          <Row label="Blur screenshots" desc="Screenshots open blurred for everyone until a viewer turns the blur off">
            <Switch on={s.blurScreenshots} onChange={(v) => void put({ blurScreenshots: v }, v ? 'Screenshots are blurred by default' : 'Screenshot blur off')} label="Blur screenshots" disabled={locked} />
          </Row>
          <Row label="Idle after" desc="No keyboard or mouse activity for this long counts as idle (agent 1.3 or later)">
            {select('idle', withCurrent(IDLE, s.idleAfterSec, (v) => `${v} seconds`), s.idleAfterSec, (v) => void put({ idleAfterSec: v }, 'Idle time saved'))}
          </Row>
          <Row label="Tell employees about live view" desc="Always on. Employees see a notice while their screen is viewed.">
            <Switch on onChange={() => undefined} label="Live view notice" disabled />
          </Row>
          <Row label="Employee privacy page" desc="Employees can see exactly what’s tracked">
            <Switch on={s.privacyPageEnabled} onChange={(v) => void put({ privacyPageEnabled: v }, v ? 'Privacy page on' : 'Privacy page off')} label="Employee privacy page" disabled={locked} />
          </Row>
        </section>
      )}
      {s && tab === 'Tracking' && <AiToolsSettings />}

      {s && tab === 'Integrations' && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(260px,1fr))', gap: 12 }}>
          {integ('slack', 'Slack', 'Alerts and access requests in a channel')}
          {integ('teams', 'Microsoft Teams', 'Alerts and access requests in a Teams channel')}
          {integ('webhook', 'Webhooks', 'Send events to your own systems')}
        </div>
      )}

      {s && tab === 'Security' && (
        <>
          {!s.canEditSecurity && <div className="card pad sub">Only Super Admins can change security settings.</div>}
          <SupportAccessCard />
          <section className="card pad" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <div><h2>Single sign-on</h2><div className="sub">OpenID Connect with Microsoft Entra ID, Google, Okta or any OIDC provider</div></div>
              {s.sso.issuer ? <span className="pill g">Configured</span> : <span className="pill n">Not configured</span>}
            </div>
            {s.sso.issuer && <div className="note mono">{s.sso.issuer} · {s.sso.clientId}{s.sso.domains.length ? ` · ${s.sso.domains.join(', ')}` : ''}</div>}
            <div className="row">
              <button type="button" className="btn sm p" disabled={secLocked} onClick={ssoSetup}>{s.sso.issuer ? 'Edit' : 'Set up SSO'}</button>
              {s.sso.issuer && <button type="button" className="btn sm d" disabled={secLocked} onClick={() => void put({ sso: null }, 'Single sign-on removed')}>Remove</button>}
            </div>
          </section>
          <WebLoginAccess value={s.webLogin || { blockedRoles: [], allowUsers: [] }} disabled={secLocked} onSave={(webLogin, msg) => put({ webLogin }, msg)} />
          <section className="card pad">
            <h2>Access rules</h2>
            <Row label="Require single sign-on" desc="Everyone except Super Admins must sign in through your identity provider">
              <Switch on={s.requireSso} onChange={(v) => void put({ requireSso: v }, v ? 'Single sign-on is now required' : 'Single sign-on is optional')} label="Require single sign-on" disabled={secLocked || !s.sso.issuer} />
            </Row>
            <Row label="Require two-step sign-in" desc="Every web role must use an authenticator app code at sign-in">
              <Switch on={s.require2fa} onChange={(v) => void put({ require2fa: v }, v ? 'Two-step sign-in is now required' : 'Two-step sign-in is optional')} label="Require two-step sign-in" disabled={secLocked} />
            </Row>
            <Row label="Sign people out after" desc="Inactive web sessions end automatically">
              {select('timeout', withCurrent(TIMEOUTS, s.sessionTimeoutMin, (v) => `${v} minutes`), s.sessionTimeoutMin, (v) => void put({ sessionTimeoutMin: v }, 'Session timeout saved'), secLocked)}
            </Row>
            <Row label="Your two-step sign-in" desc="Set up an authenticator app for your own account">
              <button type="button" className="btn sm" onClick={() => router.push('/account')}>Open</button>
            </Row>
            <Row label="Audit log" desc="Every export, with who and when">
              <button type="button" className="btn sm" onClick={() => router.push('/audit')}>Open audit log</button>
            </Row>
          </section>
        </>
      )}
    </>
  );
}

export default function Page() {
  return <Suspense fallback={<div className="empty">Loading…</div>}><SettingsPage /></Suspense>;
}
