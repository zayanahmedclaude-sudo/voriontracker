'use client';

// Developers & API (prototype pDevelopers): API keys for the read-only public
// API, signed outgoing webhooks with a delivery log, and an API reference.
// The prototype's "MCP server" and "SIEM" tabs come in later phases.

import { useCallback, useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore } from '@/store/auth';
import { Chips, Icon, PageHead, Pill, Switch, useUI, type Tone } from '@/components/ui';
import { MigrationNote } from '@/components/portal';
import { NoAccess } from '@/components/NoAccess';
import { useAccess } from '@/lib/useAccess';
import { useTimeDisplay } from '@/lib/useTimeDisplay';

type Can = { c: boolean; u: boolean; d: boolean };
type Scope = { key: string; label: string; hint: string; path: string };
type ApiKey = {
  id: string; name: string; prefix: string; scopes: string[]; rateLimitPerMin: number;
  createdAt: string; createdBy: string | null; lastUsedAt: string | null; lastUsedIp: string | null;
  expiresAt: string | null; revokedAt: string | null; revokedBy: string | null; status: 'active' | 'revoked' | 'expired';
};
type KeysData = { migrated: boolean; can: Can; baseUrl: string; defaultRateLimit: number; maxRateLimit: number; scopes: Scope[]; keys: ApiKey[] };
type Hook = {
  id: string; url: string; description: string | null; events: string[]; active: boolean; secretHint: string;
  createdAt: string; createdBy: string | null;
  last: { status: 'pending' | 'delivered' | 'failed'; code: number | null; at: string; event: string } | null;
  counts: { delivered: number; failed: number; pending: number };
};
type HooksData = { migrated: boolean; can: Can; encrypted: boolean; events: Array<{ key: string; label: string }>; webhooks: Hook[] };
type Delivery = {
  id: string; webhookId: string; url: string; event: string; status: 'pending' | 'delivered' | 'failed'; attempts: number;
  responseStatus: number | null; responseMs: number | null; error: string | null; createdAt: string; deliveredAt: string | null; nextAttemptAt: string | null;
};

const TABS = ['API keys', 'Webhooks', 'API reference'] as const;
type Tab = typeof TABS[number];
const STATUS_FILTERS = ['All', 'Pending', 'Delivered', 'Failed'] as const;
type StatusFilter = typeof STATUS_FILTERS[number];
const KEY_TONE: Record<ApiKey['status'], Tone> = { active: 'g', revoked: 'n', expired: 'a' };
const DELIVERY_TONE: Record<Delivery['status'], Tone> = { delivered: 'g', pending: 'a', failed: 'r' };
const MIGRATION_FILE = 'migrations/20261212_insights.sql';

const PRE: CSSProperties = {
  margin: 0, fontSize: 12, background: 'var(--bg)', border: '1px solid var(--line)', borderRadius: 8, padding: 12,
  color: 'var(--lime)', whiteSpace: 'pre-wrap', overflowX: 'auto',
};
const Code = ({ children }: { children: ReactNode }) => <pre className="mono" style={PRE}>{children}</pre>;
const cap = (s: string) => s[0].toUpperCase() + s.slice(1);

export default function DevelopersPage() {
  const { token } = useAuthStore();
  const { can } = useAccess();
  const { modal, toast, closeModal } = useUI();
  const display = useTimeDisplay();
  const [tab, setTab] = useState<Tab>('API keys');
  const [keys, setKeys] = useState<KeysData | null>(null);
  const [hooks, setHooks] = useState<HooksData | null>(null);
  const [deliveries, setDeliveries] = useState<Delivery[]>([]);
  const [hookFilter, setHookFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('All');
  const [error, setError] = useState('');
  const [origin, setOrigin] = useState('');
  useEffect(() => { setOrigin(window.location.origin); }, []);

  const loadKeys = useCallback(async () => {
    if (!token) return;
    try { setKeys(await apiFetch<KeysData>('/api/developers/keys', { token, expect: 'json' })); setError(''); }
    catch (e: any) { setError(e?.message || 'Couldn’t load API keys'); }
  }, [token]);
  const loadHooks = useCallback(async () => {
    if (!token) return;
    try { setHooks(await apiFetch<HooksData>('/api/developers/webhooks', { token, expect: 'json' })); }
    catch (e: any) { setError(e?.message || 'Couldn’t load webhooks'); }
  }, [token]);
  const loadDeliveries = useCallback(async () => {
    if (!token) return;
    const q = new URLSearchParams();
    if (hookFilter) q.set('webhookId', hookFilter);
    if (statusFilter !== 'All') q.set('status', statusFilter.toLowerCase());
    try { setDeliveries((await apiFetch<{ deliveries: Delivery[] }>(`/api/developers/deliveries?${q}`, { token, expect: 'json' })).deliveries || []); }
    catch { setDeliveries([]); }
  }, [token, hookFilter, statusFilter]);
  useEffect(() => { void loadKeys(); void loadHooks(); }, [loadKeys, loadHooks]);
  useEffect(() => { if (tab === 'Webhooks') void loadDeliveries(); }, [tab, loadDeliveries]);

  const send = async <T,>(path: string, method: 'POST' | 'PATCH' | 'DELETE', body?: object): Promise<T | null> => {
    try {
      return await apiFetch<T>(path, { token: token || undefined, method, expect: 'json', ...(body ? { body: JSON.stringify(body) } : {}) });
    } catch (e: any) { toast(e?.message || 'Couldn’t save', 'warn'); return null; }
  };
  const copy = async (text: string, what: string) => {
    try { await navigator.clipboard.writeText(text); toast(`${what} copied`); }
    catch { toast('Couldn’t copy. Select the text and copy it yourself.', 'warn'); }
  };

  // Shown once: the full API key or webhook secret.
  const showOnce = (title: string, value: string, what: string, note: string) => setTimeout(() => modal({
    title,
    body: (
      <>
        <p className="sub" style={{ margin: 0 }}>{note}</p>
        <textarea className="in mono" rows={2} readOnly value={value} aria-label={what} style={{ height: 'auto', padding: 10 }}
          onFocus={(e) => e.currentTarget.select()} />
      </>
    ),
    foot: <>
      <button type="button" className="btn p" onClick={() => void copy(value, what)}><Icon name="copy" size={14} color="#0C0F14" />Copy {what.toLowerCase()}</button>
      <button type="button" className="btn" onClick={closeModal}>Done</button>
    </>,
  }), 0);

  // ------------------------------------------------------------- API keys

  const newKey = () => keys && modal({
    title: 'New API key',
    body: (
      <>
        <div className="fld"><label htmlFor="nk-n">Name</label><input id="nk-n" className="in" name="name" maxLength={80} placeholder="e.g. Data warehouse" /></div>
        <div className="fld"><span className="note">What the key can read (read-only)</span>
          {keys.scopes.map((s) => (
            <label key={s.key} className="row" style={{ gap: 8, fontSize: 13.5, flexWrap: 'nowrap' }}>
              <input type="checkbox" name={`scope_${s.key}`} />
              <span><b style={{ fontWeight: 500 }}>{s.label}</b> <span className="note">· {s.hint}</span></span>
            </label>
          ))}
        </div>
        <div className="grid" style={{ gridTemplateColumns: '1fr 1fr', gap: 10 }}>
          <div className="fld"><label htmlFor="nk-r">Requests per minute</label>
            <input id="nk-r" className="in" type="number" min={1} max={keys.maxRateLimit} name="rate" defaultValue={keys.defaultRateLimit} /></div>
          <div className="fld"><label htmlFor="nk-e">Expires</label>
            <select id="nk-e" className="in" name="expires" defaultValue="">
              <option value="">Never</option><option value="30">In 30 days</option><option value="90">In 90 days</option><option value="365">In 1 year</option>
            </select></div>
        </div>
      </>
    ),
    ok: 'Create key',
    onOk: async (v) => {
      if (!v.name) { toast('Name the key', 'warn'); return false; }
      const scopes = Object.fromEntries(keys.scopes.filter((s) => v[`scope_${s.key}`]).map((s) => [s.key, 'r']));
      if (!Object.keys(scopes).length) { toast('Pick at least one thing the key can read', 'warn'); return false; }
      const r = await send<{ key: string }>('/api/developers/keys', 'POST', { name: v.name, scopes, rateLimitPerMin: v.rate, expiresInDays: v.expires || undefined });
      if (!r) return false;
      await loadKeys();
      showOnce('Copy your key now', r.key, 'Key', 'You won’t see it again. Store it in your secrets manager.');
    },
  });

  const revokeKey = (k: ApiKey) => modal({
    title: `Revoke ${k.name}?`,
    body: <p className="sub" style={{ margin: 0 }}>Apps using this key stop working right away. This can’t be undone; create a new key if you need one.</p>,
    ok: 'Revoke', danger: true,
    onOk: async () => {
      if (!(await send(`/api/developers/keys?id=${encodeURIComponent(k.id)}`, 'DELETE'))) return false;
      toast(`API key revoked: ${k.name}`);
      await loadKeys();
    },
  });

  // ------------------------------------------------------------- webhooks

  const hookFields = (h?: Hook) => hooks && (
    <>
      <div className="fld"><label htmlFor="wh-u">URL</label><input id="wh-u" className="in mono" name="url" type="url" placeholder="https://example.com/hourkeepr" defaultValue={h?.url} /></div>
      <div className="fld"><label htmlFor="wh-d">Description (optional)</label><input id="wh-d" className="in" name="description" maxLength={200} defaultValue={h?.description || ''} /></div>
      <div className="fld"><span className="note">Send these events</span>
        {hooks.events.filter((e) => e.key !== 'test.ping').map((e) => (
          <label key={e.key} className="row" style={{ gap: 8, fontSize: 13.5, flexWrap: 'nowrap' }}>
            <input type="checkbox" name={`ev_${e.key}`} defaultChecked={h ? h.events.includes(e.key) : false} />
            <span>{e.label} <span className="mono note">{e.key}</span></span>
          </label>
        ))}
      </div>
      <span className="note">Must be https and reachable on the internet. Each request is signed with a secret you get after saving.</span>
    </>
  );
  const eventsFrom = (v: Record<string, string | boolean>) => (hooks?.events || []).filter((e) => v[`ev_${e.key}`]).map((e) => e.key);

  const addHook = () => modal({
    title: 'Add webhook',
    body: hookFields(),
    ok: 'Add webhook',
    onOk: async (v) => {
      const events = eventsFrom(v);
      if (!v.url) { toast('Enter the URL', 'warn'); return false; }
      if (!events.length) { toast('Pick at least one event', 'warn'); return false; }
      const r = await send<{ secret: string }>('/api/developers/webhooks', 'POST', { url: v.url, description: v.description, events });
      if (!r) return false;
      await loadHooks();
      showOnce('Copy your signing secret now', r.secret, 'Secret', 'Use it to check the X-HourKeepr-Signature header. You won’t see it again; you can rotate it later.');
    },
  });

  const editHook = (h: Hook) => modal({
    title: 'Edit webhook',
    body: hookFields(h),
    ok: 'Save',
    onOk: async (v) => {
      const events = eventsFrom(v);
      if (!events.length) { toast('Pick at least one event', 'warn'); return false; }
      if (!(await send('/api/developers/webhooks', 'PATCH', { id: h.id, url: v.url, description: v.description, events }))) return false;
      toast('Webhook saved');
      await loadHooks();
    },
  });

  const toggleHook = async (h: Hook, active: boolean) => {
    if (await send('/api/developers/webhooks', 'PATCH', { id: h.id, active })) { toast(active ? 'Webhook on' : 'Webhook off'); await loadHooks(); }
  };

  const rotateSecret = (h: Hook) => modal({
    title: 'Rotate signing secret?',
    body: <p className="sub" style={{ margin: 0 }}>Requests are signed with the new secret straight away. Update your receiver right after this.</p>,
    ok: 'Rotate', danger: true,
    onOk: async () => {
      const r = await send<{ secret: string }>('/api/developers/webhooks', 'PATCH', { id: h.id, rotateSecret: true });
      if (!r?.secret) return false;
      await loadHooks();
      showOnce('Copy your new signing secret', r.secret, 'Secret', 'You won’t see it again.');
    },
  });

  const deleteHook = (h: Hook) => modal({
    title: 'Delete webhook?',
    body: <p className="sub" style={{ margin: 0 }}><span className="mono">{h.url}</span> stops getting events and its delivery log is removed.</p>,
    ok: 'Delete', danger: true,
    onOk: async () => {
      if (!(await send(`/api/developers/webhooks?id=${encodeURIComponent(h.id)}`, 'DELETE'))) return false;
      toast('Webhook deleted');
      if (hookFilter === h.id) setHookFilter('');
      await loadHooks();
    },
  });

  const testHook = async (h: Hook) => {
    toast('Sending test event…');
    const r = await send<{ ok: boolean; status: number | null; ms: number; error: string | null }>('/api/developers/test', 'POST', { webhookId: h.id });
    if (r) toast(r.ok ? `Test event sent: test.ping → ${r.status} in ${r.ms} ms` : `Test event failed: ${r.error || `HTTP ${r.status}`}`, r.ok ? undefined : 'warn');
    await Promise.all([loadHooks(), loadDeliveries()]);
  };

  const retry = async (d: Delivery) => {
    const r = await send<{ ok: boolean; status: number | null; error: string | null }>('/api/developers/deliveries', 'POST', { id: d.id });
    if (r) toast(r.ok ? `Delivered: ${d.event} → ${r.status}` : `Still failing: ${r.error || `HTTP ${r.status}`}`, r.ok ? undefined : 'warn');
    await Promise.all([loadHooks(), loadDeliveries()]);
  };

  if (!can('developers', 'r')) return <NoAccess module="developers" />;
  if (!keys || !hooks) return error ? <div className="card empty">{error}</div> : <div className="empty">Loading developer settings…</div>;
  const migrated = keys.migrated && hooks.migrated;
  const base = keys.baseUrl || origin;

  // ------------------------------------------------------------- tabs

  const keysTab = (
    <>
      <section className="card">
        <div className="hd"><h2>API keys</h2>
          {keys.can.c && migrated && <button type="button" className="btn sm p" onClick={newKey}><Icon name="plus" size={12} color="#0C0F14" />New key</button>}</div>
        <div className="list">
          {keys.keys.map((k) => (
            <div key={k.id} className="li">
              <span style={{ flex: 1, minWidth: 0 }}>
                <b style={{ fontWeight: 500 }}>{k.name}</b>
                <span className="mono note" style={{ display: 'block' }}>{k.prefix}•••••••• · {k.scopes.map((s) => keys.scopes.find((x) => x.key === s)?.label || s).join(', ') || 'no scopes'} · {k.rateLimitPerMin}/min</span>
              </span>
              <span className="note">
                Created {display.date(k.createdAt, undefined, { short: true })}{k.createdBy ? ` by ${k.createdBy}` : ''}
                {' · '}{k.lastUsedAt ? `used ${display.dateTime(k.lastUsedAt)}${k.lastUsedIp ? ` from ${k.lastUsedIp}` : ''}` : 'never used'}
                {k.status === 'revoked' && k.revokedAt ? ` · revoked ${display.date(k.revokedAt, undefined, { short: true })}${k.revokedBy ? ` by ${k.revokedBy}` : ''}` : ''}
                {k.status !== 'revoked' && k.expiresAt ? ` · expires ${display.date(k.expiresAt, undefined, { short: true })}` : ''}
              </span>
              <Pill tone={KEY_TONE[k.status]}>{cap(k.status)}</Pill>
              {keys.can.d && k.status !== 'revoked' && <button type="button" className="btn sm d" onClick={() => revokeKey(k)}>Revoke</button>}
            </div>
          ))}
          {!keys.keys.length && <div className="empty">{migrated ? 'No keys yet. Create one to read HourKeepr data from your own systems.' : 'Keys can be created once the migration is applied.'}</div>}
        </div>
      </section>
      <section className="card pad">
        <div className="note" style={{ marginBottom: 8 }}>Example request</div>
        <Code>{`curl "${base}/api/v1/timesheets?from=2026-11-16&to=2026-11-22" \\\n  -H "Authorization: Bearer $HOURKEEPR_API_KEY"`}</Code>
      </section>
    </>
  );

  const hookName = (id: string) => hooks.webhooks.find((h) => h.id === id)?.url.replace(/^https:\/\//, '') || 'Deleted webhook';
  const webhooksTab = (
    <>
      <section className="card">
        <div className="hd"><h2>Webhooks</h2>
          {hooks.can.c && migrated && <button type="button" className="btn sm p" onClick={addHook}><Icon name="plus" size={12} color="#0C0F14" />Add webhook</button>}</div>
        <div className="list">
          {hooks.webhooks.map((h) => (
            <div key={h.id} className="li" style={{ flexWrap: 'wrap' }}>
              <span style={{ flex: 1, minWidth: 240 }}>
                <span className="mono" style={{ display: 'block', wordBreak: 'break-all' }}>{h.url}</span>
                <span className="note" style={{ display: 'block' }}>
                  {h.description ? `${h.description} · ` : ''}secret ••••{h.secretHint} · 30 days: {h.counts.delivered} delivered, {h.counts.failed} failed{h.counts.pending ? `, ${h.counts.pending} waiting` : ''}
                </span>
                <span className="row" style={{ gap: 4, marginTop: 6 }}>{h.events.map((e) => <span key={e} className="pill n mono">{e}</span>)}</span>
              </span>
              {h.last
                ? <Pill tone={DELIVERY_TONE[h.last.status]}>{cap(h.last.status)}{h.last.code ? ` · ${h.last.code}` : ''}</Pill>
                : <Pill tone="n">No deliveries yet</Pill>}
              <Switch on={h.active} label={`Webhook ${h.url} active`} disabled={!hooks.can.u} onChange={(v) => void toggleHook(h, v)} />
              {hooks.can.u && <button type="button" className="btn sm" onClick={() => void testHook(h)}><Icon name="send" size={12} />Send test event</button>}
              <button type="button" className="btn sm gh" onClick={() => setHookFilter(h.id)}>Deliveries</button>
              {hooks.can.u && <button type="button" className="btn sm gh" onClick={() => editHook(h)}>Edit</button>}
              {hooks.can.u && <button type="button" className="btn sm gh" onClick={() => rotateSecret(h)}><Icon name="key" size={12} />Rotate secret</button>}
              {hooks.can.d && <button type="button" className="btn sm gh" aria-label={`Delete webhook ${h.url}`} onClick={() => deleteHook(h)}><Icon name="trash" size={12} /></button>}
            </div>
          ))}
          {!hooks.webhooks.length && <div className="empty">{migrated ? 'No webhooks yet. Add one to get events as they happen.' : 'Webhooks can be added once the migration is applied.'}</div>}
        </div>
      </section>
      <div className="note">
        Retries after a failed delivery: 1 min, 5 min, 30 min, 2 h, 6 h and 24 h, then it’s marked failed. Signing secrets are stored
        {hooks.encrypted ? ' encrypted.' : ' as plain text in the database (set MFA_ENCRYPTION_KEY on the server to encrypt them).'}
      </div>
      <section className="card">
        <div className="hd"><h2>Delivery log</h2>
          <div className="row" style={{ gap: 8 }}>
            <select className="in" aria-label="Webhook" value={hookFilter} onChange={(e) => setHookFilter(e.target.value)} style={{ maxWidth: 260 }}>
              <option value="">All webhooks</option>
              {hooks.webhooks.map((h) => <option key={h.id} value={h.id}>{h.url.replace(/^https:\/\//, '')}</option>)}
            </select>
            <Chips options={STATUS_FILTERS.map((s) => [s, undefined] as const)} value={statusFilter} onChange={setStatusFilter} />
            <button type="button" className="btn sm gh" aria-label="Refresh" onClick={() => void loadDeliveries()}><Icon name="refresh" size={12} /></button>
          </div>
        </div>
        <div style={{ overflowX: 'auto' }}>
          <table>
            <thead><tr><th>Event</th><th>Webhook</th><th>Status</th><th>Attempts</th><th>Response</th><th>Time</th><th /></tr></thead>
            <tbody>
              {deliveries.map((d) => (
                <tr key={d.id}>
                  <td className="mono">{d.event}</td>
                  <td className="mono note" style={{ maxWidth: 240, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={d.url}>{hookName(d.webhookId)}</td>
                  <td>
                    <Pill tone={DELIVERY_TONE[d.status]}>{cap(d.status)}</Pill>
                    {d.status === 'pending' && d.nextAttemptAt && <span className="note" style={{ display: 'block' }}>next {display.time(d.nextAttemptAt)}</span>}
                  </td>
                  <td className="mono">{d.attempts}</td>
                  <td>
                    <span className="mono">{d.responseStatus ?? '—'}</span>{d.responseMs != null && <span className="note"> · {d.responseMs} ms</span>}
                    {d.error && <span className="note" style={{ display: 'block', maxWidth: 280, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={d.error}>{d.error}</span>}
                  </td>
                  <td className="note">{display.dateTime(d.createdAt)}</td>
                  <td>{hooks.can.u && d.status !== 'delivered' && <button type="button" className="btn sm" onClick={() => void retry(d)}><Icon name="refresh" size={12} />Retry</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {!deliveries.length && <div className="empty">No deliveries{statusFilter !== 'All' || hookFilter ? ' match these filters' : ' yet'}.</div>}
        </div>
      </section>
    </>
  );

  const endpoints: Array<{ scope: string; path: string; params: Array<[string, string]>; example: string; fields: string }> = [
    { scope: 'people', path: '/api/v1/people', params: [['limit', '1–500, default 100'], ['cursor', 'from the previous page’s next'], ['status', 'active, suspended, … (optional)']],
      example: '/api/v1/people?limit=100', fields: 'id, name, email, role, team { id, name }, status, timeZone' },
    { scope: 'hours', path: '/api/v1/hours', params: [['from', 'YYYY-MM-DD (shift date)'], ['to', 'YYYY-MM-DD, at most 62 days after from'], ['limit', '1–500'], ['cursor', '']],
      example: '/api/v1/hours?from=2026-11-01&to=2026-11-30', fields: 'personId, name, date, workedSeconds, idleSeconds, breakSeconds, firstActivityAt, lastActivityAt (days without tracked time are left out)' },
    { scope: 'timesheets', path: '/api/v1/timesheets', params: [['from', 'YYYY-MM-DD (work date)'], ['to', 'at most 62 days'], ['kind', 'manual_time, timesheet_correction, leave, shift_swap'], ['status', 'pending, approved, denied, cancelled'], ['limit', ''], ['cursor', '']],
      example: '/api/v1/timesheets?from=2026-11-16&to=2026-11-22&status=approved', fields: 'id, kind, status, workDate, employee, requestedStart, requestedEnd, minutes, adjustMinutes, swapWith, decidedBy, decidedAt, createdAt' },
    { scope: 'clients', path: '/api/v1/clients', params: [['status', 'active, paused, archived (optional)'], ['limit', ''], ['cursor', '']],
      example: '/api/v1/clients', fields: 'id, name, status, timeZone, hours { timeZone, start, end, workDays, since }, staffIds, followingHoursIds (no rates or invoices)' },
  ];
  const verifySnippet = `// Node 18+: verify X-HourKeepr-Signature before trusting a webhook.
import crypto from 'node:crypto';

export function verifyHourKeepr(rawBody, header, secret, toleranceSec = 300) {
  const parts = Object.fromEntries(String(header).split(',').map((p) => p.split('=')));
  const t = Number(parts.t);
  if (!t || Math.abs(Date.now() / 1000 - t) > toleranceSec) return false; // replayed or stale
  const expected = crypto.createHmac('sha256', secret).update(\`\${t}.\${rawBody}\`).digest('hex');
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(parts.v1 || '', 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Express: keep the raw body for the check.
app.post('/hourkeepr', express.raw({ type: 'application/json' }), (req, res) => {
  const raw = req.body.toString('utf8');
  if (!verifyHourKeepr(raw, req.get('X-HourKeepr-Signature'), process.env.HOURKEEPR_WEBHOOK_SECRET)) return res.sendStatus(401);
  const event = JSON.parse(raw); // { id, event, createdAt, workspaceId, data }
  res.sendStatus(200); // answer 2xx within 10 s; process the event afterwards
});`;

  const referenceTab = (
    <>
      <section className="card pad" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <h2>Basics</h2>
        <div className="row" style={{ flexWrap: 'nowrap', background: 'var(--bg)', border: '1px solid var(--line)', borderRadius: 10, padding: '10px 10px 10px 14px' }}>
          <code className="mono" style={{ flex: 1, fontSize: 12.5, color: 'var(--lime)' }}>{base}/api/v1</code>
          <button type="button" className="btn sm" onClick={() => void copy(`${base}/api/v1`, 'Base URL')}><Icon name="copy" size={12} />Copy</button>
        </div>
        <span className="sub">Send your key in every request: <span className="mono">Authorization: Bearer shf_live_…</span>. Sign-in tokens don’t work here. Every endpoint is read-only (GET) and returns only your workspace’s data.</span>
        <span className="sub">Responses are JSON: <span className="mono">{'{ "data": [...], "next": "<cursor>" }'}</span>. When <span className="mono">next</span> is present, pass it as <span className="mono">?cursor=</span> to get the next page. Responses are never cached (<span className="mono">Cache-Control: no-store</span>).</span>
        <span className="sub">Rate limit: per key per minute ({keys.defaultRateLimit} by default, up to {keys.maxRateLimit}). Every response has <span className="mono">X-RateLimit-Limit</span> and <span className="mono">X-RateLimit-Remaining</span>; over the limit you get <span className="mono">429</span> with <span className="mono">Retry-After</span> (seconds).</span>
        <span className="sub">Errors: <span className="mono">401</span> unknown, revoked or expired key · <span className="mono">403</span> the key lacks the scope · <span className="mono">400</span> bad parameters · <span className="mono">429</span> rate limit. The body is <span className="mono">{'{ "error": "…" }'}</span>.</span>
      </section>
      {endpoints.map((e) => (
        <section key={e.path} className="card pad" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <h2 className="mono" style={{ fontSize: 15 }}>GET {e.path}</h2>
            <Pill tone="n">Scope: {keys.scopes.find((s) => s.key === e.scope)?.label || e.scope}</Pill>
          </div>
          <span className="note">Returns: {e.fields}</span>
          <table>
            <thead><tr><th>Parameter</th><th>Value</th></tr></thead>
            <tbody>{e.params.map(([p, d]) => <tr key={p}><td className="mono">{p}</td><td className="note">{d || '—'}</td></tr>)}</tbody>
          </table>
          <Code>{`curl "${base}${e.example}" \\\n  -H "Authorization: Bearer $HOURKEEPR_API_KEY"`}</Code>
        </section>
      ))}
      <section className="card pad" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <h2>Webhooks</h2>
        <span className="sub">Each event is a POST with a JSON body <span className="mono">{'{ id, event, createdAt, workspaceId, data }'}</span> and these headers:</span>
        <table>
          <tbody>
            <tr><td className="mono">X-HourKeepr-Event</td><td className="note">The event, e.g. request.approved</td></tr>
            <tr><td className="mono">X-HourKeepr-Delivery</td><td className="note">Delivery id (the same on retries; use it to ignore duplicates)</td></tr>
            <tr><td className="mono">X-HourKeepr-Signature</td><td className="note mono">t=&lt;unix seconds&gt;,v1=&lt;hex HMAC-SHA256(secret, t + &quot;.&quot; + raw body)&gt;</td></tr>
            <tr><td className="mono">User-Agent</td><td className="note mono">HourKeepr-Webhooks/1</td></tr>
          </tbody>
        </table>
        <span className="sub">Answer with any 2xx within 10 seconds. Otherwise we retry after 1 min, 5 min, 30 min, 2 h, 6 h and 24 h. Redirects aren’t followed.</span>
        <span className="sub">Events: {hooks.events.map((e) => e.key).join(', ')}.</span>
        <div className="note" style={{ marginTop: 4 }}>Verifying webhook signatures (Node)</div>
        <Code>{verifySnippet}</Code>
      </section>
    </>
  );

  return (
    <>
      <PageHead sub="Connect HourKeepr to your own systems" title="Developers & API" />
      {!migrated && <MigrationNote file={MIGRATION_FILE} />}
      <Chips options={TABS.map((t) => [t, t === 'API keys' ? keys.keys.filter((k) => k.status === 'active').length : t === 'Webhooks' ? hooks.webhooks.length : undefined] as const)} value={tab} onChange={setTab} />
      {tab === 'API keys' && keysTab}
      {tab === 'Webhooks' && webhooksTab}
      {tab === 'API reference' && referenceTab}
    </>
  );
}
