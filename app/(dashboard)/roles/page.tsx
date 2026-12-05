'use client';

// Roles & access (prototype pRoles), on /api/access/roles. A role can only
// lose rights its built-in base role has; boxes the base role doesn't allow
// are shown as "—". Requests tab handles "Request access" from NoAccess.

import { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore } from '@/store/auth';
import { MODULE_GROUPS, MODULES, type ModuleKey, type Op, type PermissionMap } from '@/lib/access-model';
import { Chips, Icon, Switch, initials, useUI } from '@/components/ui';
import { useAccess } from '@/lib/useAccess';
import { useTimeDisplay } from '@/lib/useTimeDisplay';

type Member = { id: string; name: string; email: string };
type RoleRow = {
  key: string; name: string; description: string; baseRole: string; isCustom: boolean; locked: boolean; edited: boolean;
  scope: string; permissions: PermissionMap; defaults: PermissionMap; require2fa: boolean; blurScreenshots: boolean; people: Member[];
};
type Candidate = { id: string; name: string; email: string; role: string; accessRole: string | null };
type Req = { id: string; module: string; module_label: string; page?: string | null; reason?: string | null; status: string; created_at: string; requester_name?: string; requester_email?: string; requester_role_label?: string; decision_note?: string | null };
type Tab = 'Roles' | 'Requests';

const TONES: Record<string, [string, string]> = {
  superadmin: ['var(--daylight-soft)', 'var(--daylight-text)'], admin: ['var(--info-soft)', 'var(--info)'], hr: ['var(--warning-soft)', 'var(--warning)'], executive: ['var(--dusk-soft)', 'var(--dusk)'],
  client: ['var(--success-soft)', 'var(--success)'], qa_manager: ['var(--danger-soft)', 'var(--danger)'], qa_lead: ['var(--danger-soft)', 'var(--danger)'], qa: ['var(--danger-soft)', 'var(--danger)'], employee: ['var(--s2)', 'var(--ink2)'],
};
const tone = (r: RoleRow) => (r.isCustom ? ['var(--s3)', 'var(--ink)'] : TONES[r.key] || ['var(--s3)', 'var(--ink)']);
const CODES: Record<string, string> = { superadmin: 'SA', admin: 'AD', hr: 'HR', executive: 'EX', client: 'CL', qa_manager: 'QM', qa_lead: 'QL', qa: 'QA', employee: 'EM' };
/** Two-letter badge, like the prototype (AD, HR, EM…). */
const code = (r: { key: string; name: string }) => CODES[r.key] || (r.name.trim().includes(' ') ? initials(r.name) : r.name.trim().slice(0, 2).toUpperCase());
const OPS: Op[] = ['c', 'r', 'u', 'd'];
const OP_NAME: Record<Op, string> = { c: 'Create', r: 'Read', u: 'Update', d: 'Delete' };

function RolesPage() {
  const td = useTimeDisplay();
  const when = (v: string) => td.dateTime(v);
  const { token } = useAuthStore();
  const params = useSearchParams();
  const { modal, closeModal, toast } = useUI();
  const { refresh: refreshAccess } = useAccess();
  const [tab, setTab] = useState<Tab>(params.get('tab') === 'requests' ? 'Requests' : 'Roles');
  const [roles, setRoles] = useState<RoleRow[]>([]);
  const [people, setPeople] = useState<Candidate[]>([]);
  const [migrated, setMigrated] = useState(true);
  const [error, setError] = useState('');
  const [selKey, setSelKey] = useState('qa');
  const [draft, setDraft] = useState<{ permissions: PermissionMap; require2fa: boolean; blurScreenshots: boolean } | null>(null);
  const [requests, setRequests] = useState<Req[]>([]);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!token) return;
    try {
      const d = await apiFetch<{ migrated: boolean; roles: RoleRow[]; people: Candidate[] }>('/api/access/roles', { token, expect: 'json' });
      setRoles(d.roles); setPeople(d.people); setMigrated(d.migrated); setError('');
    } catch (e: any) { setError(e?.message || 'Couldn’t load roles'); }
  }, [token]);
  const loadRequests = useCallback(async () => {
    if (!token) return;
    try { setRequests(await apiFetch<Req[]>('/api/access/requests', { token, expect: 'json' })); } catch { setRequests([]); }
  }, [token]);
  useEffect(() => { void load(); void loadRequests(); }, [load, loadRequests]);

  const sel = roles.find((r) => r.key === selKey) || roles[0];
  useEffect(() => { setDraft(null); }, [selKey]);
  const cur = draft || (sel ? { permissions: sel.permissions, require2fa: sel.require2fa, blurScreenshots: sel.blurScreenshots } : null);
  const dirty = useMemo(() => {
    if (!draft || !sel) return 0;
    let n = 0;
    for (const m of MODULES) for (const o of OPS) if ((draft.permissions[m.key] || '').includes(o) !== (sel.permissions[m.key] || '').includes(o)) n++;
    if (draft.require2fa !== sel.require2fa) n++;
    if (draft.blurScreenshots !== sel.blurScreenshots) n++;
    return n;
  }, [draft, sel]);
  const pending = requests.filter((r) => r.status === 'pending');

  const toggle = (k: ModuleKey, o: Op) => {
    if (!sel || sel.locked || !cur) return;
    const has = (cur.permissions[k] || '').includes(o);
    const next = OPS.filter((x) => (x === o ? !has : (cur.permissions[k] || '').includes(x))).join('');
    setDraft({ ...cur, permissions: { ...cur.permissions, [k]: next } });
  };
  const toggleAll = (k: ModuleKey) => {
    if (!sel || sel.locked || !cur) return;
    const allowed = sel.defaults[k] || '';
    const allOn = allowed.split('').every((o) => (cur.permissions[k] || '').includes(o));
    setDraft({ ...cur, permissions: { ...cur.permissions, [k]: allOn ? '' : allowed } });
  };

  const save = async () => {
    if (!sel || !draft || !token) return;
    setBusy(true);
    try {
      await apiFetch('/api/access/roles', { token, method: 'PUT', body: JSON.stringify({ key: sel.key, ...draft }), expect: 'json' });
      toast(`Saved permissions for ${sel.name}`);
      setDraft(null);
      await load(); await refreshAccess();
    } catch (e: any) { toast(e?.message || 'Couldn’t save', 'warn'); }
    finally { setBusy(false); }
  };

  const reset = () => sel && modal({
    title: `Reset ${sel.name} to defaults?`,
    body: <p className="sub" style={{ margin: 0 }}>{sel.name} gets its built-in rights back. People in this role see the change at their next page load.</p>,
    ok: 'Reset role',
    onOk: async () => {
      try { await apiFetch(`/api/access/roles?key=${encodeURIComponent(sel.key)}`, { token: token || undefined, method: 'DELETE', expect: 'json' }); toast(`${sel.name} reset to defaults`); setDraft(null); await load(); await refreshAccess(); }
      catch (e: any) { toast(e?.message || 'Couldn’t reset', 'warn'); return false; }
    },
  });

  const remove = () => sel && modal({
    title: `Delete ${sel.name}?`,
    body: <p className="sub" style={{ margin: 0 }}>{sel.people.length ? `${sel.people.length} ${sel.people.length === 1 ? 'person goes' : 'people go'} back to the built-in role.` : 'Nobody is in this role.'}</p>,
    ok: 'Delete role', danger: true,
    onOk: async () => {
      try { await apiFetch(`/api/access/roles?key=${encodeURIComponent(sel.key)}`, { token: token || undefined, method: 'DELETE', expect: 'json' }); toast(`Deleted role: ${sel.name}`); setSelKey('qa'); await load(); }
      catch (e: any) { toast(e?.message || 'Couldn’t delete', 'warn'); return false; }
    },
  });

  const newRole = () => modal({
    title: 'New role',
    body: (
      <>
        <div className="fld"><label htmlFor="nr-n">Role name</label><input id="nr-n" className="in" name="name" placeholder="e.g. Team Lead" /></div>
        <div className="fld"><label htmlFor="nr-d">What is it for?</label><input id="nr-d" className="in" name="description" placeholder="e.g. Sees the timeline, no screenshots" /></div>
        <div className="fld"><label htmlFor="nr-c">Start from</label>
          <select id="nr-c" className="in" name="from" defaultValue="qa">
            {roles.filter((r) => r.key !== 'superadmin').map((r) => <option key={r.key} value={r.key}>Copy of {r.name}</option>)}
          </select>
        </div>
        <div className="note">A custom role can have fewer rights than the role it starts from, never more. People keep their built-in role and are moved into the custom role from this page.</div>
      </>
    ),
    ok: 'Create role',
    onOk: async (v) => {
      if (!v.name) { toast('Name the role', 'warn'); return false; }
      try {
        const r = await apiFetch<{ key: string }>('/api/access/roles', { token: token || undefined, method: 'POST', body: JSON.stringify({ name: v.name, description: v.description, from: v.from }), expect: 'json' });
        toast(`Created role: ${v.name}`); await load(); setSelKey(r.key);
      } catch (e: any) { toast(e?.message || 'Couldn’t create the role', 'warn'); return false; }
    },
  });

  const assign = (userId: string, roleKey: string | null, name: string) => apiFetch('/api/access/roles', { token: token || undefined, method: 'PATCH', body: JSON.stringify({ userId, roleKey }), expect: 'json' })
    .then(async () => { toast(roleKey ? `${name} moved to ${sel?.name}` : `${name} moved back to their built-in role`); await load(); })
    .catch((e) => toast(e?.message || 'Couldn’t change the role', 'warn'));

  const addPerson = () => {
    if (!sel) return;
    const options = people.filter((p) => p.role === sel.baseRole && p.accessRole !== sel.key);
    modal({
      title: `Add people to ${sel.name}`,
      body: options.length ? (
        <div className="fld"><label htmlFor="ap-p">Person</label>
          <select id="ap-p" className="in" name="person">{options.map((p) => <option key={p.id} value={p.id}>{p.name} · {p.email}</option>)}</select>
          <span className="note">Only people whose built-in role matches this role’s base can be added.</span>
        </div>
      ) : <p className="sub" style={{ margin: 0 }}>Nobody with the matching built-in role is available.</p>,
      ok: options.length ? 'Add to role' : undefined,
      onOk: async (v) => { const p = options.find((x) => x.id === v.person); if (p) await assign(p.id, sel.key, p.name); },
    });
  };

  const compare = () => modal({
    title: 'Compare roles',
    body: (
      <>
        <div className="scroll" style={{ margin: '0 -20px' }}>
          <table style={{ fontSize: 12 }}>
            <thead><tr><th>Module</th>{roles.map((r) => <th key={r.key} style={{ textAlign: 'center' }} title={r.name}>{code(r)}</th>)}</tr></thead>
            <tbody>
              {MODULES.map((m) => (
                <tr key={m.key}><td>{m.label}</td>{roles.map((r) => {
                  const v = r.permissions[m.key] || '';
                  return <td key={r.key} className="mono" style={{ textAlign: 'center', color: v ? 'var(--lime)' : 'var(--line-strong)' }}>{(v || '—').toUpperCase()}</td>;
                })}</tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="note">C create · R read · U update · D delete</div>
      </>
    ),
    foot: <button type="button" className="btn p" onClick={closeModal}>Close</button>,
  });

  const decide = (r: Req, status: 'approved' | 'denied') => modal({
    title: status === 'approved' ? `Approve ${r.requester_name}’s request?` : `Deny ${r.requester_name}’s request?`,
    body: (
      <>
        <p className="sub" style={{ margin: 0 }}>
          {status === 'approved'
            ? `Approving only records your decision and tells ${r.requester_name}. To actually give access, change their role or this role’s rights for ${r.module_label}.`
            : `${r.requester_name} is told the request was denied.`}
        </p>
        <div className="fld"><label htmlFor="rq-n">Note (optional)</label><textarea id="rq-n" className="in" name="note" rows={2} /></div>
      </>
    ),
    ok: status === 'approved' ? 'Approve' : 'Deny', danger: status === 'denied',
    onOk: async (v) => {
      try { await apiFetch('/api/access/requests', { token: token || undefined, method: 'PATCH', body: JSON.stringify({ id: r.id, status, note: v.note }), expect: 'json' }); toast(status === 'approved' ? 'Request approved' : 'Request denied'); await loadRequests(); await refreshAccess(); }
      catch (e: any) { toast(e?.message || 'Couldn’t save', 'warn'); return false; }
    },
  });

  const t = sel ? tone(sel) : ['', ''];

  return (
    <>
      <div className="ph">
        <div><div className="sub">{roles.length} roles · changes apply at each person’s next page load</div><h1>Roles &amp; access</h1></div>
        <div className="row">
          {tab === 'Roles' && <>
            {dirty > 0 && <span className="sub" style={{ color: 'var(--amber)' }}>{dirty} unsaved {dirty === 1 ? 'change' : 'changes'}</span>}
            <button type="button" className="btn" onClick={compare} disabled={!roles.length}>Compare roles</button>
            <button type="button" className="btn" onClick={newRole} disabled={!migrated}><Icon name="plus" size={14} />New role</button>
            <button type="button" className="btn p" onClick={() => void save()} disabled={!dirty || busy || !migrated}>{busy ? 'Saving…' : 'Save role'}</button>
          </>}
        </div>
      </div>

      <Chips value={tab} onChange={setTab} options={[['Roles', roles.length], ['Requests', pending.length || undefined]] as const} />

      {!migrated && (
        <div className="card row" style={{ gap: 12, padding: '12px 16px', borderColor: 'color-mix(in srgb, var(--warning) 35%, transparent)', background: 'var(--warning-soft)' }}>
          <Icon name="alert" size={18} color="var(--warning)" />
          <span style={{ flex: 1, fontSize: 13.5 }}>Editing roles needs the database update in <span className="mono">migrations/20261203_roles_settings_security.sql</span>. Until it’s applied, everyone keeps their built-in rights.</span>
        </div>
      )}
      {error && <div className="card empty" style={{ color: 'var(--danger)' }}>{error}</div>}

      {tab === 'Requests' ? (
        <section className="card">
          <div className="hd"><h2>Access requests</h2><span className="note">From people who opened a page they can’t see</span></div>
          <div className="list">
            {requests.length ? requests.map((r) => (
              <div className="li" key={r.id}>
                <span className="av">{initials(r.requester_name || '?')}</span>
                <span style={{ flex: '1 1 220px' }}>
                  <b style={{ fontWeight: 500 }}>{r.requester_name}</b> <span className="note">({r.requester_role_label})</span> wants <b style={{ fontWeight: 500 }}>{r.module_label}</b>
                  <span className="note" style={{ display: 'block' }}>{when(r.created_at)}{r.reason ? ` · “${r.reason}”` : ''}{r.decision_note ? ` · note: ${r.decision_note}` : ''}</span>
                </span>
                {r.status === 'pending' ? (
                  <>
                    <button type="button" className="btn sm p" onClick={() => decide(r, 'approved')}>Approve</button>
                    <button type="button" className="btn sm d" onClick={() => decide(r, 'denied')}>Deny</button>
                  </>
                ) : <span className={`pill ${r.status === 'approved' ? 'g' : 'n'}`}>{r.status === 'approved' ? 'Approved' : 'Denied'}</span>}
              </div>
            )) : <div className="empty">No access requests.</div>}
          </div>
        </section>
      ) : (
        <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%,250px),1fr))' }}>
          <section className="card" style={{ padding: 8 }}>
            {roles.map((r) => {
              const [bg, fg] = tone(r);
              return (
                <button key={r.key} type="button" className={`selbtn ${r.key === sel?.key ? 'on' : ''}`} style={{ borderRadius: 10, padding: 10 }} onClick={() => setSelKey(r.key)}>
                  <span style={{ width: 32, height: 32, borderRadius: 9, display: 'grid', placeItems: 'center', fontSize: 11, fontWeight: 700, flex: 'none', background: bg, color: fg }}>{code(r)}</span>
                  <span style={{ flex: 1, display: 'flex', flexDirection: 'column' }}>
                    <span style={{ fontWeight: 500 }}>{r.name}</span>
                    <span className="note">{r.scope} · {r.people.length} {r.people.length === 1 ? 'person' : 'people'}{r.edited && !r.isCustom ? ' · edited' : ''}</span>
                  </span>
                  {r.locked && <Icon name="lock" size={13} color="var(--mute)" />}
                </button>
              );
            })}
          </section>

          {sel && cur && (
            <div className="span2" style={{ gridColumn: 'span 3', display: 'flex', flexDirection: 'column', gap: 14, minWidth: 0 }}>
              <section className="card pad" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <div className="row" style={{ gap: 12, flexWrap: 'nowrap' }}>
                    <span style={{ width: 44, height: 44, borderRadius: 12, display: 'grid', placeItems: 'center', fontSize: 13, fontWeight: 700, flex: 'none', background: t[0], color: t[1] }}>{code(sel)}</span>
                    <div>
                      <div className="disp" style={{ fontSize: 20, fontWeight: 600 }}>{sel.name}</div>
                      <div className="sub">{sel.description}{sel.isCustom ? ` · based on ${roles.find((r) => r.key === sel.baseRole)?.name || sel.baseRole}` : ''}</div>
                    </div>
                  </div>
                  <div className="row">
                    {!sel.isCustom && sel.edited && !sel.locked && <button type="button" className="btn sm" onClick={reset}>Reset to defaults</button>}
                    {sel.isCustom && <button type="button" className="btn sm d" onClick={remove}><Icon name="trash" size={13} />Delete role</button>}
                  </div>
                </div>
                <div className="row">
                  <span className="sub">Can see data for</span>
                  <div className="seg" role="radiogroup" aria-label="Data scope">
                    {['Only themselves', 'Assigned people', 'Everyone'].map((s) => (
                      <button key={s} type="button" role="radio" aria-checked={s === sel.scope} className={s === sel.scope ? 'on' : ''} disabled>{s}</button>
                    ))}
                  </div>
                  <span className="note">Set by the built-in role</span>
                </div>
                {sel.locked && <div className="sub card" style={{ padding: '10px 12px', background: 'var(--s2)' }}>Super Admin always has full access so nobody can lock themselves out. Create a new role to customise.</div>}
              </section>

              <section className="card" style={{ overflow: 'hidden' }}>
                <div className="scroll">
                  <table>
                    <thead><tr><th>Module</th>{OPS.map((o) => <th key={o} style={{ textAlign: 'center', width: 84 }}><span style={{ display: 'block', color: 'var(--ink)', fontSize: 12.5 }}>{OP_NAME[o]}</span></th>)}<th style={{ textAlign: 'center', width: 76 }}>All</th></tr></thead>
                    {MODULE_GROUPS.map((g) => (
                      <tbody key={g.label}>
                        <tr><td colSpan={6} style={{ fontSize: 12, color: 'var(--vio)', fontWeight: 500, paddingTop: 16 }}>{g.label}</td></tr>
                        {g.modules.map((m) => {
                          const allowed = sel.defaults[m.key] || '';
                          const val = cur.permissions[m.key] || '';
                          const allOn = !!allowed && allowed.split('').every((o) => val.includes(o));
                          return (
                            <tr key={m.key}>
                              <td><b style={{ fontWeight: 500, display: 'block' }}>{m.label}</b><span className="note">{m.hint}</span></td>
                              {OPS.map((o) => (
                                <td key={o} style={{ textAlign: 'center' }}>
                                  {allowed.includes(o) ? (
                                    <button type="button" className={`cb ${val.includes(o) ? 'on' : ''} ${o === 'd' ? 'del' : ''}`} role="checkbox" aria-checked={val.includes(o)}
                                      aria-label={`${OP_NAME[o]} ${m.label}`} title={m.opHints?.[o]} disabled={sel.locked || !migrated}
                                      style={sel.locked ? { opacity: 0.55 } : undefined} onClick={() => toggle(m.key, o)}>
                                      <Icon name="check" size={14} color="#0C0F14" />
                                    </button>
                                  ) : <span style={{ color: 'var(--line-strong)' }} aria-label="Not available for this role" title={m.ops.includes(o) ? 'Not available for this role type' : 'Not applicable'}>—</span>}
                                </td>
                              ))}
                              <td style={{ textAlign: 'center' }}>{allowed && <button type="button" className="btn sm" disabled={sel.locked || !migrated} onClick={() => toggleAll(m.key)}>{allOn ? 'None' : 'All'}</button>}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    ))}
                  </table>
                </div>
              </section>

              <section className="card pad">
                {([
                  ['blurScreenshots', 'Blur screenshots', 'Screenshots open blurred for this role until someone turns the blur off.'],
                  ['require2fa', 'Require two-step sign-in', 'People in this role must use an authenticator app code at every sign-in.'],
                ] as const).map(([k, l, d], i) => (
                  <div key={k} className="row" style={{ flexWrap: 'nowrap', padding: '12px 0', ...(i ? { borderTop: '1px solid var(--line-soft)' } : {}) }}>
                    <div style={{ flex: 1 }}><div style={{ fontWeight: 500 }}>{l}</div><div className="note">{d}</div></div>
                    <Switch on={sel.locked ? true : cur[k]} onChange={(v) => setDraft({ ...cur, [k]: v })} label={l} disabled={sel.locked || !migrated} />
                  </div>
                ))}
              </section>

              {sel.key !== 'superadmin' && (
                <section className="card">
                  <div className="hd">
                    <h2>People in this role</h2>
                    {sel.isCustom && <button type="button" className="btn sm" onClick={addPerson}><Icon name="plus" size={13} />Add people</button>}
                  </div>
                  <div className="list">
                    {sel.people.length ? sel.people.map((p) => (
                      <div className="li" key={p.id}>
                        <span className="who" style={{ flex: 1 }}><span className="av">{initials(p.name)}</span><span><b>{p.name}</b><small>{p.email}</small></span></span>
                        {sel.isCustom && <button type="button" className="btn sm gh" onClick={() => void assign(p.id, null, p.name)}>Remove</button>}
                      </div>
                    )) : <div className="empty">{sel.isCustom ? 'Nobody yet. Add people whose built-in role matches.' : 'Nobody has this role.'}</div>}
                  </div>
                </section>
              )}
            </div>
          )}
        </div>
      )}
    </>
  );
}

export default function Page() {
  return <Suspense fallback={<div className="empty">Loading…</div>}><RolesPage /></Suspense>;
}
