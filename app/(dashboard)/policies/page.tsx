'use client';

// Policies (prototype pPolicies). "Describe a policy in plain words" is AI
// and arrives later; rules are added with the Add buttons. Department and
// person overrides from the previous page are kept as their own section.

import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore } from '@/store/auth';
import { canManageSecurity, canViewSecurity, normalizeRole } from '@/lib/roles';
import { Chips, Icon, Switch, useUI, type ModalValues } from '@/components/ui';

type Scope = 'global' | 'department' | 'employee';
type Dept = { id: string; name: string };
type Emp = { id: string; name: string; email: string; departmentId: string | null };
type Policy = { blockApps: boolean; blockWebsites: boolean; showWarning: boolean; killProcess: boolean };
type Override = { id: string; scopeType: Scope; departmentId: string | null; departmentName?: string | null; employeeEmail: string | null } & { [K in keyof Policy]: boolean | null };
type AppRule = { id: string; displayName: string; processName: string; reason: string | null; enabled: boolean; scopeType: Scope; departmentId: string | null; departmentName?: string | null; employeeEmail: string | null };
type SiteRule = { id: string; domain: string; reason: string | null; enabled: boolean; scopeType: Scope; departmentId: string | null; departmentName?: string | null; employeeEmail: string | null };
type Tab = 'Applications' | 'Websites';

const GLOBALS: Array<[keyof Policy, string, string]> = [
  ['blockWebsites', 'Website blocking', 'Block listed domains in every browser.'],
  ['blockApps', 'Application blocking', 'Stop listed apps from launching.'],
  ['showWarning', 'Warning popup', 'Tell the employee why something was blocked.'],
  ['killProcess', 'Close blocked apps automatically', 'End the process if a blocked app is already running.'],
];

export default function PoliciesPage() {
  const { token, user } = useAuthStore();
  const { modal, toast } = useUI();
  const role = normalizeRole(user?.role);
  const canManage = canManageSecurity(role);
  const canView = canViewSecurity(role);
  const [policy, setPolicy] = useState<Policy>({ blockApps: false, blockWebsites: false, showWarning: false, killProcess: false });
  const [overrides, setOverrides] = useState<Override[]>([]);
  const [depts, setDepts] = useState<Dept[]>([]);
  const [emps, setEmps] = useState<Emp[]>([]);
  const [apps, setApps] = useState<AppRule[]>([]);
  const [sites, setSites] = useState<SiteRule[]>([]);
  const [tab, setTab] = useState<Tab>('Applications');
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    if (!token) return;
    try {
      const [p, a, w] = await Promise.all([
        apiFetch<any>('/api/policies', { token, expect: 'json' }),
        apiFetch<AppRule[]>('/api/blocked/apps', { token, expect: 'json' }),
        apiFetch<SiteRule[]>('/api/blocked/websites', { token, expect: 'json' }),
      ]);
      setPolicy({ blockApps: !!p.blockApps, blockWebsites: !!p.blockWebsites, showWarning: !!p.showWarning, killProcess: !!p.killProcess });
      setOverrides(Array.isArray(p.overrides) ? p.overrides : []);
      setDepts(Array.isArray(p.departments) ? p.departments : []);
      setEmps(Array.isArray(p.employees) ? p.employees : []);
      setApps(Array.isArray(a) ? a : []);
      setSites(Array.isArray(w) ? w : []);
    } catch (e: any) {
      toast(e?.message || 'Couldn’t load policies', 'warn');
    } finally { setLoading(false); }
  }, [token, toast]);
  useEffect(() => { void load(); }, [load]);

  const call = (path: string, method: string, body?: unknown) =>
    apiFetch(path, { token: token || undefined, method, body: body === undefined ? undefined : JSON.stringify(body), expect: 'json' });

  const toggleGlobal = async (k: keyof Policy) => {
    if (!canManage) return;
    const next = { ...policy, [k]: !policy[k] };
    setPolicy(next);
    try { await call('/api/policies', 'PUT', next); toast('Policy updated for every agent'); }
    catch (e: any) { setPolicy(policy); toast(e?.message || 'Couldn’t save', 'warn'); }
  };

  const scopeLabel = (r: { scopeType: Scope; departmentId: string | null; departmentName?: string | null; employeeEmail: string | null }) =>
    r.scopeType === 'global' ? 'Everyone' : r.scopeType === 'department' ? (r.departmentName || depts.find((d) => d.id === r.departmentId)?.name || 'A department') : (emps.find((e) => e.email === r.employeeEmail)?.name || r.employeeEmail || 'One person');

  // Shared "applies to" fields. Value format: "global", "dept:<id>" or "emp:<email>".
  const scopeField = (id: string, current = 'global') => (
    <div className="fld">
      <label htmlFor={id}>Applies to</label>
      <select id={id} className="in" name="scope" defaultValue={current}>
        <option value="global">Everyone</option>
        <optgroup label="Department">{depts.map((d) => <option key={d.id} value={`dept:${d.id}`}>{d.name}</option>)}</optgroup>
        <optgroup label="One person">{emps.map((e) => <option key={e.id} value={`emp:${e.email}`}>{e.name}</option>)}</optgroup>
      </select>
    </div>
  );
  const scopeOf = (r: { scopeType: Scope; departmentId: string | null; employeeEmail: string | null }) =>
    r.scopeType === 'department' ? `dept:${r.departmentId}` : r.scopeType === 'employee' ? `emp:${r.employeeEmail}` : 'global';
  const parseScope = (v: ModalValues) => {
    const s = String(v.scope || 'global');
    if (s.startsWith('dept:')) return { scopeType: 'department' as Scope, departmentId: s.slice(5), employeeEmail: null };
    if (s.startsWith('emp:')) {
      const email = s.slice(4);
      return { scopeType: 'employee' as Scope, departmentId: emps.find((e) => e.email === email)?.departmentId || null, employeeEmail: email };
    }
    return { scopeType: 'global' as Scope, departmentId: null, employeeEmail: null };
  };

  const editApp = (a?: AppRule) => modal({
    title: a ? `Edit ${a.displayName}` : 'Add an app rule',
    body: (
      <>
        <div className="fld"><label htmlFor="r-n">App name</label><input id="r-n" className="in" name="name" defaultValue={a?.displayName} placeholder="e.g. Spotify" /></div>
        <div className="fld"><label htmlFor="r-p">Process name</label><input id="r-p" className="in mono" name="proc" defaultValue={a?.processName} placeholder="spotify.exe" /></div>
        {scopeField('r-s', a ? scopeOf(a) : 'global')}
        <div className="fld"><label htmlFor="r-r">Reason</label><input id="r-r" className="in" name="reason" defaultValue={a?.reason || ''} placeholder="e.g. Entertainment" /></div>
      </>
    ),
    ok: a ? 'Save rule' : 'Add rule',
    onOk: async (v) => {
      const name = String(v.name || '');
      if (!name) { toast('Give the app a name', 'warn'); return false; }
      const body = { displayName: name, processName: String(v.proc || `${name.toLowerCase().replace(/\s+/g, '')}.exe`), reason: String(v.reason || '') || null, enabled: a ? a.enabled : true, ...parseScope(v) };
      try {
        await call('/api/blocked/apps', a ? 'PUT' : 'POST', a ? { id: a.id, ...body } : body);
        setTab('Applications');
        toast(a ? 'Rule saved' : `Added app rule: ${name}`);
        await load();
      } catch (e: any) { toast(e?.message || 'Couldn’t save the rule', 'warn'); return false; }
    },
  });

  const editSite = (s?: SiteRule) => modal({
    title: s ? `Edit ${s.domain}` : 'Block a website',
    body: (
      <>
        <div className="fld"><label htmlFor="s-d">Domain</label><input id="s-d" className="in mono" name="domain" defaultValue={s?.domain} placeholder="youtube.com" /></div>
        {scopeField('s-s', s ? scopeOf(s) : 'global')}
        <div className="fld"><label htmlFor="s-r">Reason</label><input id="s-r" className="in" name="reason" defaultValue={s?.reason || ''} placeholder="e.g. Streaming" /></div>
      </>
    ),
    ok: s ? 'Save' : 'Block website',
    onOk: async (v) => {
      const domain = String(v.domain || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
      if (!/\./.test(domain)) { toast('Enter a domain like example.com', 'warn'); return false; }
      const body = { domain, reason: String(v.reason || '') || null, enabled: s ? s.enabled : true, ...parseScope(v) };
      try {
        await call('/api/blocked/websites', s ? 'PUT' : 'POST', s ? { id: s.id, ...body } : body);
        setTab('Websites');
        toast(s ? 'Saved' : `Blocked website: ${domain}`);
        await load();
      } catch (e: any) { toast(e?.message || 'Couldn’t save', 'warn'); return false; }
    },
  });

  const toggleApp = async (a: AppRule) => {
    setApps((l) => l.map((x) => x.id === a.id ? { ...x, enabled: !a.enabled } : x));
    try { await call('/api/blocked/apps', 'PUT', { id: a.id, enabled: !a.enabled }); toast(`${!a.enabled ? 'Enforcing' : 'Paused'} ${a.displayName} rule`); }
    catch (e: any) { setApps((l) => l.map((x) => x.id === a.id ? a : x)); toast(e?.message || 'Couldn’t save', 'warn'); }
  };
  const toggleSite = async (s: SiteRule) => {
    setSites((l) => l.map((x) => x.id === s.id ? { ...x, enabled: !s.enabled } : x));
    try { await call('/api/blocked/websites', 'PUT', { id: s.id, enabled: !s.enabled }); toast(`${!s.enabled ? 'Blocking' : 'Paused'} ${s.domain}`); }
    catch (e: any) { setSites((l) => l.map((x) => x.id === s.id ? s : x)); toast(e?.message || 'Couldn’t save', 'warn'); }
  };

  const confirmDelete = (title: string, text: string, path: string) => modal({
    title, body: <p className="sub" style={{ margin: 0 }}>{text}</p>, ok: 'Delete rule', danger: true,
    onOk: async () => {
      try { await call(path, 'DELETE'); toast('Rule deleted'); await load(); }
      catch (e: any) { toast(e?.message || 'Couldn’t delete', 'warn'); return false; }
    },
  });

  const tri = (v: boolean | null) => v === null ? 'inherit' : v ? 'true' : 'false';
  const editOverride = (o?: Override) => modal({
    title: o ? 'Edit override' : 'Add an override',
    body: (
      <>
        {scopeField('o-s', o ? scopeOf(o) : depts[0] ? `dept:${depts[0].id}` : 'global')}
        {GLOBALS.map(([k, label]) => (
          <div className="fld" key={k}>
            <label htmlFor={`o-${k}`}>{label}</label>
            <select id={`o-${k}`} className="in" name={k} defaultValue={o ? tri(o[k]) : 'inherit'}>
              <option value="inherit">Same as global</option><option value="true">On</option><option value="false">Off</option>
            </select>
          </div>
        ))}
      </>
    ),
    ok: 'Save override',
    onOk: async (v) => {
      const pick = (k: keyof Policy) => v[k] === 'inherit' ? undefined : v[k] === 'true';
      try {
        await call('/api/policies', 'POST', { id: o?.id, ...parseScope(v), blockApps: pick('blockApps'), blockWebsites: pick('blockWebsites'), showWarning: pick('showWarning'), killProcess: pick('killProcess') });
        toast('Override saved');
        await load();
      } catch (e: any) { toast(e?.message || 'Couldn’t save', 'warn'); return false; }
    },
  });

  if (!canView) return <div className="card empty">Your role can’t see security policies.</div>;

  return (
    <>
      <div className="ph">
        <div><div className="sub">Applies to every agent · departments and people can override</div><h1>Policies</h1></div>
        {canManage && <div className="row"><button type="button" className="btn p" onClick={() => editApp()}><Icon name="plus" size={14} color="#0C0F14" />Add rule</button></div>}
      </div>

      <section className="card pad">
        <h2>Global enforcement</h2>
        <p className="note" style={{ margin: '4px 0 6px' }}>Default behaviour for every department.</p>
        {GLOBALS.map(([k, label, desc], i) => (
          <div key={k} className="row" style={{ flexWrap: 'nowrap', padding: '12px 0', ...(i ? { borderTop: '1px solid var(--line-soft)' } : {}) }}>
            <div style={{ flex: 1 }}><div style={{ fontWeight: 500 }}>{label}</div><div className="note">{desc}</div></div>
            <Switch on={policy[k]} onChange={() => void toggleGlobal(k)} label={label} disabled={!canManage || loading} />
          </div>
        ))}
      </section>

      <section className="card">
        <div className="hd">
          <Chips value={tab} onChange={setTab} options={[['Applications', apps.length], ['Websites', sites.length]] as const} />
          {canManage && <button type="button" className="btn sm" onClick={() => (tab === 'Websites' ? editSite() : editApp())}><Icon name="plus" size={13} />Add {tab === 'Websites' ? 'website' : 'app'}</button>}
        </div>
        {tab === 'Applications' ? (
          <div className="scroll">
            <table className="stack">
              <thead><tr><th>Application</th><th>Process</th><th>Applies to</th><th>Reason</th><th>Enforced</th><th><span className="sr">Actions</span></th></tr></thead>
              <tbody>
                {apps.length ? apps.map((a) => (
                  <tr key={a.id}>
                    <td data-l="Application"><div className="who"><span className="av" style={{ borderRadius: 8 }}>{a.displayName[0]?.toUpperCase()}</span><b>{a.displayName}</b></div></td>
                    <td data-l="Process" className="mono sub">{a.processName}</td>
                    <td data-l="Applies to" className="sub">{scopeLabel(a)}</td>
                    <td data-l="Reason"><span className="pill n">{a.reason || '—'}</span></td>
                    <td data-l="Enforced"><Switch on={a.enabled} onChange={() => void toggleApp(a)} label={`Enforce ${a.displayName}`} disabled={!canManage} /></td>
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      {canManage && <>
                        <button type="button" className="btn sm gh" onClick={() => editApp(a)}>Edit</button>
                        <button type="button" className="btn sm d" aria-label={`Delete ${a.displayName} rule`}
                          onClick={() => confirmDelete(`Delete the ${a.displayName} rule?`, `${a.processName} will be allowed again for ${scopeLabel(a)}.`, `/api/blocked/apps?id=${encodeURIComponent(a.id)}`)}>
                          <Icon name="trash" size={14} />
                        </button>
                      </>}
                    </td>
                  </tr>
                )) : <tr><td colSpan={6} className="empty">{loading ? 'Loading…' : 'No app rules.'}</td></tr>}
              </tbody>
            </table>
          </div>
        ) : sites.length ? (
          <div className="list">
            {sites.map((s) => (
              <div className="li" key={s.id}>
                <span className="mono" style={{ flex: 1 }}>{s.domain}</span>
                <span className="sub">{scopeLabel(s)}{s.reason ? ` · ${s.reason}` : ''}</span>
                <Switch on={s.enabled} onChange={() => void toggleSite(s)} label={`Block ${s.domain}`} disabled={!canManage} />
                {canManage && <>
                  <button type="button" className="btn sm gh" onClick={() => editSite(s)}>Edit</button>
                  <button type="button" className="btn sm d" onClick={() => confirmDelete(`Unblock ${s.domain}?`, `${s.domain} will be allowed again for ${scopeLabel(s)}.`, `/api/blocked/websites?id=${encodeURIComponent(s.id)}`)}>Remove</button>
                </>}
              </div>
            ))}
          </div>
        ) : (
          <div className="empty">
            {loading ? 'Loading…' : policy.blockWebsites ? 'No websites blocked yet, even though website blocking is on.' : 'No websites blocked yet.'}
            {canManage && !loading && <div className="row" style={{ justifyContent: 'center', marginTop: 12 }}><button type="button" className="btn" onClick={() => editSite()}>Add a website</button></div>}
          </div>
        )}
      </section>

      <section className="card">
        <div className="hd">
          <div><h2>Overrides</h2><div className="note">Different enforcement for a department or one person</div></div>
          {canManage && <button type="button" className="btn sm" onClick={() => editOverride()}><Icon name="plus" size={13} />Add override</button>}
        </div>
        <div className="list">
          {overrides.length ? overrides.map((o) => (
            <div className="li" key={o.id}>
              <span style={{ flex: 1 }}>
                <b style={{ fontWeight: 500 }}>{scopeLabel(o)}</b>
                <span className="note" style={{ display: 'block' }}>
                  {GLOBALS.filter(([k]) => o[k] !== null).map(([k, label]) => `${label} ${o[k] ? 'on' : 'off'}`).join(' · ') || 'Same as global'}
                </span>
              </span>
              {canManage && <>
                <button type="button" className="btn sm gh" onClick={() => editOverride(o)}>Edit</button>
                <button type="button" className="btn sm d" onClick={() => confirmDelete('Delete this override?', `${scopeLabel(o)} goes back to the global settings.`, `/api/policies?id=${encodeURIComponent(o.id)}`)}>Remove</button>
              </>}
            </div>
          )) : <div className="empty">No overrides. Everyone follows the global settings.</div>}
        </div>
      </section>
    </>
  );
}
