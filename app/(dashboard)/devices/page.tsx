'use client';

// Devices (prototype pDevices). "Pulse found N issues" becomes rule-based
// fleet hygiene checks: duplicates, people who left, stale and unassigned.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore } from '@/store/auth';
import { Chips, Icon, downloadText, toCsv, useUI, type Tone } from '@/components/ui';
import { useTimeDisplay } from '@/lib/useTimeDisplay';
import { csvTimestamp } from '@/lib/format';

type Device = { id: string; device_name: string; status: 'active' | 'revoked'; assigned_employee_id?: string | null; assigned_employee_name?: string | null; assigned_employee_email?: string | null; assigned_employee_code?: string | null; created_at: string; last_seen_at?: string | null };
type Pending = { id: string; device_name: string; requested_employee_name: string; created_at: string; expires_at: string; workspace_id?: string | null; workspace_name?: string | null; code_hint?: string | null };
type User = { id: string; full_name?: string | null; name?: string | null; email?: string | null; employee_code?: string | null; role?: string | null; account_status?: string | null };
type Issue = 'dup' | 'left' | 'stale' | 'unassigned' | '';
type Tab = 'All' | 'Needs action' | 'Healthy' | 'Revoked';

const STALE_DAYS = 7;
const userName = (u: User) => u.full_name || u.name || u.email || 'Unnamed employee';
const norm = (v: unknown) => String(v || '').trim().toLowerCase();
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
const HEALTH: Record<Issue, [string, Tone]> = { dup: ['Duplicate', 'a'], left: ['Person left', 'a'], stale: ['Stale', 'n'], unassigned: ['Unassigned', 'a'], '': ['Healthy', 'g'] };
const GROUP: Record<Exclude<Issue, ''>, { color: string; action: string; weight: number }> = {
  dup: { color: 'var(--warning)', action: 'Revoke old records', weight: 6 },
  left: { color: 'var(--warning)', action: 'Revoke their devices', weight: 4 },
  unassigned: { color: 'var(--warning)', action: 'Show them', weight: 3 },
  stale: { color: 'var(--mute)', action: 'Show them', weight: 2 },
};

export default function DevicesPage() {
  const td = useTimeDisplay();
  const fmt = (v?: string | null) => (v ? td.dateTime(v) : 'Never');
  const { token, user } = useAuthStore();
  const router = useRouter();
  const { modal, toast } = useUI();
  const isSuper = user?.role === 'superadmin';
  const [devices, setDevices] = useState<Device[]>([]);
  const [pending, setPending] = useState<Pending[]>([]);
  const [users, setUsers] = useState<User[]>([]);
  const [assign, setAssign] = useState<Record<string, string>>({});
  const [replaceOld, setReplaceOld] = useState<Record<string, boolean>>({});
  const [busyId, setBusyId] = useState('');
  const [error, setError] = useState('');
  const [tab, setTab] = useState<Tab>('All');
  const [q, setQ] = useState('');
  const [issueFilter, setIssueFilter] = useState<Issue | null>(null);

  const assignable = useMemo(() => users.filter((u) => !['superadmin', 'super_admin', 'admin', 'executive'].includes(norm(u.role))), [users]);
  const usersById = useMemo(() => new Map(users.map((u) => [u.id, u])), [users]);
  const activeByEmployee = useMemo(() => {
    const m = new Map<string, Device[]>();
    for (const d of devices) {
      if (d.status !== 'active' || !d.assigned_employee_id) continue;
      m.set(d.assigned_employee_id, [...(m.get(d.assigned_employee_id) || []), d]);
    }
    return m;
  }, [devices]);
  const activeWithName = useCallback((name: string) => devices.filter((d) => d.status === 'active' && norm(d.device_name) === norm(name)), [devices]);

  const load = useCallback(async () => {
    if (!token) return;
    const [a, b] = await Promise.all([
      apiFetch<Device[]>('/api/devices', { token, expect: 'json' }),
      apiFetch<Pending[]>('/api/devices/pending', { token, expect: 'json' }),
    ]);
    setDevices(Array.isArray(a) ? a : []);
    setPending(Array.isArray(b) ? b : []);
    setError('');
  }, [token]);

  useEffect(() => {
    void load().catch((e) => setError(e.message));
    if (token) apiFetch<User[]>('/api/users', { token, expect: 'json' }).then((d) => setUsers(Array.isArray(d) ? d : [])).catch(() => undefined);
    const t = setInterval(() => void load().catch(() => undefined), 10_000);
    return () => clearInterval(t);
  }, [load, token]);

  // Fleet hygiene: one issue per active device, most serious first.
  const issueOf = useMemo(() => {
    const m = new Map<string, Issue>();
    const byName = new Map<string, Device[]>();
    for (const d of devices) if (d.status === 'active') byName.set(norm(d.device_name), [...(byName.get(norm(d.device_name)) || []), d]);
    const now = Date.now();
    for (const d of devices) {
      if (d.status !== 'active') { m.set(d.id, ''); continue; }
      const same = byName.get(norm(d.device_name)) || [];
      const newest = [...same].sort((x, y) => y.created_at.localeCompare(x.created_at))[0];
      const person = d.assigned_employee_id ? usersById.get(d.assigned_employee_id) : undefined;
      const left = person && person.account_status && !['active', ''].includes(norm(person.account_status));
      if (same.length > 1 && newest.id !== d.id) m.set(d.id, 'dup');
      else if (left) m.set(d.id, 'left');
      else if (!d.assigned_employee_id) m.set(d.id, 'unassigned');
      else if (!d.last_seen_at || now - new Date(d.last_seen_at).getTime() > STALE_DAYS * 86_400_000) m.set(d.id, 'stale');
      else m.set(d.id, '');
    }
    return m;
  }, [devices, usersById]);

  const issues = (['dup', 'left', 'unassigned', 'stale'] as const).map((g) => ({ g, list: devices.filter((d) => issueOf.get(d.id) === g) })).filter((x) => x.list.length);
  const score = Math.max(0, 100 - issues.reduce((a, x) => a + GROUP[x.g].weight, 0));
  const issueText = (g: Exclude<Issue, ''>, list: Device[]) => {
    const names = list.slice(0, 2).map((d) => d.assigned_employee_name || d.device_name).join(' and ') + (list.length > 2 ? ` and ${list.length - 2} more` : '');
    if (g === 'dup') return `${plural(list.length, 'older duplicate enrollment')} still active (${list.slice(0, 2).map((d) => d.device_name).join(', ')}${list.length > 2 ? '…' : ''})`;
    if (g === 'left') return `${names} ${list.length === 1 ? 'has' : 'have'} left but ${list.length === 1 ? 'their device is' : 'their devices are'} still active`;
    if (g === 'unassigned') return `${plural(list.length, 'active device')} not assigned to anyone`;
    return `${names} ${list.length === 1 ? 'hasn’t' : 'haven’t'} checked in for ${STALE_DAYS}+ days`;
  };

  const patch = async (body: unknown) => apiFetch('/api/devices', { token: token || undefined, method: 'PATCH', body: JSON.stringify(body), expect: 'json' });

  const fixIssue = (g: Exclude<Issue, ''>, list: Device[]) => {
    if (g === 'stale' || g === 'unassigned') { setIssueFilter(g); setTab('All'); return; }
    modal({
      title: `${GROUP[g].action}?`,
      body: (
        <>
          <p className="sub" style={{ margin: 0 }}>{issueText(g, list)}.</p>
          <div className="card pad" style={{ fontSize: 13 }}>
            {g === 'dup' ? 'The older record for each computer is revoked. The newest one keeps working.' : 'These devices lose access right away. Their past data is kept.'}
            <div className="mono note" style={{ marginTop: 8 }}>{list.map((d) => d.device_name).join(', ')}</div>
          </div>
        </>
      ),
      ok: GROUP[g].action,
      onOk: async () => {
        const results = await Promise.allSettled(list.map((d) => patch({ id: d.id, action: 'revoke' })));
        const failed = results.filter((r) => r.status === 'rejected').length;
        toast(failed ? `${list.length - failed} of ${list.length} revoked` : `Revoked ${plural(list.length, 'device')}`, failed ? 'warn' : undefined);
        await load().catch(() => undefined);
      },
    });
  };

  const doApprove = async (r: Pending, employeeId: string, replace: boolean, sameName: Device[]) => {
    setBusyId(r.id);
    try {
      await apiFetch('/api/devices/pending', { token: token || undefined, method: 'POST', body: JSON.stringify({ id: r.id, assignedEmployeeId: employeeId || null, replaceDeviceIds: replace ? sameName.map((d) => d.id) : [] }), expect: 'json' });
      const who = employeeId ? userName(usersById.get(employeeId) || {} as User) : 'nobody yet';
      toast(`Approved ${r.device_name} for ${who}`);
      await load();
    } catch (e: any) { toast(e?.message || 'Couldn’t approve the device', 'warn'); }
    finally { setBusyId(''); }
  };

  const approve = (r: Pending) => {
    const employeeId = assign[r.id] || '';
    const sameName = activeWithName(r.device_name);
    const replace = sameName.length > 0 && (replaceOld[r.id] ?? true);
    const others = employeeId ? (activeByEmployee.get(employeeId) || []).filter((d) => !(replace && sameName.some((s) => s.id === d.id))) : [];
    if (!others.length) { void doApprove(r, employeeId, replace, sameName); return; }
    const emp = usersById.get(employeeId);
    modal({
      title: 'Add another device?',
      body: <p className="sub" style={{ margin: 0 }}>{emp ? userName(emp) : 'This employee'} already has {plural(others.length, 'active device')}: {others.map((d) => d.device_name).join(', ')}. Screenshots from every device will appear under them.</p>,
      ok: 'Approve as additional device',
      onOk: () => { void doApprove(r, employeeId, replace, sameName); },
    });
  };

  const revoke = (d: Device) => modal({
    title: `Revoke ${d.device_name}?`,
    body: <p className="sub" style={{ margin: 0 }}>{d.assigned_employee_name || 'This computer'} won’t be tracked on it anymore. Past data is kept. They can re-enroll later.</p>,
    ok: 'Revoke device', danger: true,
    onOk: async () => {
      try { await patch({ id: d.id, action: 'revoke' }); toast(`Revoked ${d.device_name}`); await load(); }
      catch (e: any) { toast(e?.message || 'Couldn’t revoke it', 'warn'); return false; }
    },
  });

  const remove = (d: Device) => modal({
    title: `Delete ${d.device_name}?`,
    body: <p className="sub" style={{ margin: 0 }}>Its credential stops working immediately. This can’t be undone.</p>,
    ok: 'Delete permanently', danger: true,
    onOk: async () => {
      try { await apiFetch('/api/devices', { token: token || undefined, method: 'DELETE', body: JSON.stringify({ id: d.id }), expect: 'json' }); toast(`Deleted ${d.device_name}`); await load(); }
      catch (e: any) { toast(e?.message || 'Couldn’t delete it', 'warn'); return false; }
    },
  });

  const edit = (d: Device) => modal({
    title: 'Edit device',
    body: (
      <>
        <div className="fld"><label htmlFor="ed-name">Computer name</label><input id="ed-name" className="in" name="name" defaultValue={d.device_name} maxLength={120} /></div>
        <div className="fld"><label htmlFor="ed-emp">Assigned to</label>
          <select id="ed-emp" className="in" name="emp" defaultValue={d.assigned_employee_id || ''}>
            <option value="">Unassigned</option>
            {assignable.map((u) => <option key={u.id} value={u.id}>{userName(u)}{u.employee_code ? ` — ${u.employee_code}` : ''}</option>)}
          </select>
        </div>
      </>
    ),
    ok: 'Save changes',
    onOk: async (v) => {
      const name = String(v.name || '');
      if (!name) { toast('Give the computer a name', 'warn'); return false; }
      try { await patch({ id: d.id, action: 'edit', deviceName: name, assignedEmployeeId: v.emp || null }); toast('Device updated'); await load(); }
      catch (e: any) { toast(e?.message || 'Couldn’t save', 'warn'); return false; }
    },
  });

  const counts = {
    All: devices.length,
    'Needs action': devices.filter((d) => issueOf.get(d.id)).length,
    Healthy: devices.filter((d) => d.status === 'active' && !issueOf.get(d.id)).length,
    Revoked: devices.filter((d) => d.status === 'revoked').length,
  };
  const list = devices.filter((d) => {
    const issue = issueOf.get(d.id) || '';
    if (issueFilter && issue !== issueFilter) return false;
    if (tab === 'Needs action' && !issue) return false;
    if (tab === 'Healthy' && (d.status !== 'active' || issue)) return false;
    if (tab === 'Revoked' && d.status !== 'revoked') return false;
    if (!q) return true;
    return [d.device_name, d.assigned_employee_name, d.assigned_employee_email, d.assigned_employee_code].some((v) => norm(v).includes(norm(q)));
  });

  return (
    <>
      <div className="ph">
        <div><div className="sub">{counts.All - counts.Revoked} enrolled · {pending.length} waiting for approval</div><h1>Devices</h1></div>
        <div className="row">
          <button type="button" className="btn" onClick={() => void load().then(() => toast('Refreshed')).catch((e) => toast(e.message, 'warn'))}><Icon name="refresh" size={14} />Refresh</button>
          <button type="button" className="btn p" onClick={() => router.push('/deploy')}>Deploy agent</button>
        </div>
      </div>

      {error && <div className="card empty" style={{ color: 'var(--danger)' }}>{error}</div>}

      <section className="card" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%,260px),1fr))', overflow: 'hidden' }}>
        <div className="pad row" style={{ gap: 18, flexWrap: 'nowrap', borderRight: '1px solid var(--line)' }}>
          <div style={{ position: 'relative', width: 96, height: 96, flex: 'none' }}>
            <svg width="96" height="96" viewBox="0 0 96 96" aria-hidden="true">
              <circle cx="48" cy="48" r="40" fill="none" style={{ stroke: 'var(--line)' }} strokeWidth="9" />
              <circle cx="48" cy="48" r="40" fill="none" stroke={score >= 100 ? '#5BE49B' : '#D4F65A'} strokeWidth="9" strokeLinecap="round" strokeDasharray={`${Math.round((score / 100) * 251)} 251`} transform="rotate(-90 48 48)" />
            </svg>
            <span className="disp" style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', fontSize: 26, fontWeight: 600 }}>{score}</span>
          </div>
          <div>
            <div className="disp" style={{ fontSize: 17, fontWeight: 600 }}>Fleet hygiene</div>
            <div className="sub" style={{ marginTop: 4 }}>{issues.length ? `${plural(issues.length, 'fix')} would take you to 100. Nothing changes until you confirm each one.` : 'Every device is assigned, unique and active.'}</div>
          </div>
        </div>
        <div className="pad span2" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div className="note">{issues.length ? `Found ${plural(issues.length, 'issue')}` : 'Checks'}</div>
          {issues.length ? issues.map(({ g, list: l }) => (
            <div key={g} className="row" style={{ flexWrap: 'nowrap', padding: '9px 12px', background: 'var(--bg)', border: '1px solid var(--line)', borderRadius: 10 }}>
              <span className="dot" style={{ background: GROUP[g].color }} />
              <span style={{ flex: 1, fontSize: 13 }}>{issueText(g, l)}</span>
              <button type="button" className={`btn sm ${g === 'dup' || g === 'left' ? 'p' : ''}`} onClick={() => fixIssue(g, l)}>{GROUP[g].action}</button>
            </div>
          )) : <div className="row" style={{ gap: 8, color: 'var(--green)' }}><Icon name="check" size={16} /> All clear</div>}
        </div>
      </section>

      {pending.length > 0 && (
        <section className="card" style={{ borderColor: 'color-mix(in srgb, var(--daylight-text) 45%, transparent)' }}>
          <div className="hd"><h2>Waiting for approval</h2><span className="pill l">{pending.length} new</span></div>
          <div className="list">
            {pending.map((r) => {
              const sameName = activeWithName(r.device_name);
              const sel = assign[r.id] || '';
              return (
                <div className="li" key={r.id}>
                  <span className="av"><Icon name="monitor" size={15} /></span>
                  <div style={{ flex: '1 1 200px' }}>
                    <div className="mono" style={{ fontWeight: 500 }}>{r.device_name}</div>
                    <div className="note">Employee typed “{r.requested_employee_name || 'nothing'}” · {fmt(r.created_at)}</div>
                    {r.workspace_id && (
                      <div className="row note" style={{ gap: 6, marginTop: 4 }}>
                        {r.code_hint
                          ? <span className="pill g" title="The installer carried this workspace's enrollment code">Code used ···{r.code_hint}</span>
                          : <span className="pill a" title="Sent without an enrollment code (older installer). Check the name before approving.">No enrollment code</span>}
                        {r.workspace_name && <span>{r.workspace_name}</span>}
                      </div>
                    )}
                    {sameName.length > 0 && (
                      <label className="row note" style={{ gap: 6, marginTop: 4 }}>
                        <input type="checkbox" checked={replaceOld[r.id] ?? true} onChange={(e) => setReplaceOld((v) => ({ ...v, [r.id]: e.target.checked }))} style={{ accentColor: 'var(--lime)' }} />
                        Already enrolled{sameName[0].assigned_employee_name ? ` for ${sameName[0].assigned_employee_name}` : ''}; revoke the old record (reinstall)
                      </label>
                    )}
                  </div>
                  <label htmlFor={`as-${r.id}`} className="sr">Assign to</label>
                  <select id={`as-${r.id}`} className="in" style={{ height: 34 }} value={sel} onChange={(e) => setAssign((v) => ({ ...v, [r.id]: e.target.value }))}>
                    <option value="">Choose a person</option>
                    {assignable.map((u) => {
                      const n = activeByEmployee.get(u.id)?.length || 0;
                      return <option key={u.id} value={u.id}>{userName(u)}{n ? ` · ${plural(n, 'device')}` : ''}</option>;
                    })}
                  </select>
                  <button type="button" className="btn sm p" disabled={busyId === r.id} onClick={() => approve(r)}>{busyId === r.id ? 'Approving…' : 'Approve'}</button>
                </div>
              );
            })}
          </div>
        </section>
      )}

      <section className="card">
        <div className="hd">
          <Chips value={tab} onChange={(t) => { setTab(t); setIssueFilter(null); }} options={[['All', counts.All], ['Needs action', counts['Needs action']], ['Healthy', counts.Healthy], ['Revoked', counts.Revoked]] as const} />
          <div className="row">
            {issueFilter && <button type="button" className="chip on" onClick={() => setIssueFilter(null)}>{HEALTH[issueFilter][0]} <Icon name="x" size={12} /></button>}
            <label htmlFor="devq" className="sr">Search devices</label>
            <input id="devq" className="in" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search computer or person" style={{ width: 220, height: 34 }} />
            <button type="button" className="btn sm" onClick={() => downloadText('devices.csv', toCsv([['Computer', 'Assigned to', 'Status', 'Health', 'Enrolled', 'Last seen', 'Enrolled (local)', 'Last seen (local)', 'Time zone'], ...devices.map((d) => [d.device_name, d.assigned_employee_name, d.status, HEALTH[issueOf.get(d.id) || ''][0], csvTimestamp(d.created_at), csvTimestamp(d.last_seen_at), fmt(d.created_at), fmt(d.last_seen_at), td.zone])]))}>
              <Icon name="download" size={13} />CSV
            </button>
          </div>
        </div>
        <div className="scroll">
          <table className="stack">
            <thead><tr><th>Computer</th><th>Assigned to</th><th>Health</th><th>Enrolled</th><th>Last seen</th><th><span className="sr">Actions</span></th></tr></thead>
            <tbody>
              {list.length ? list.map((d) => {
                const issue = issueOf.get(d.id) || '';
                const n = d.assigned_employee_id ? activeByEmployee.get(d.assigned_employee_id)?.length || 0 : 0;
                return (
                  <tr key={d.id}>
                    <td data-l="Computer"><span className="mono" style={{ fontWeight: 500 }}>{d.device_name}</span>{n > 1 && <div className="note">{d.assigned_employee_name?.split(' ')[0]} has {n} devices</div>}</td>
                    <td data-l="Assigned to">{d.assigned_employee_name || <span className="note">Unassigned</span>}</td>
                    <td data-l="Health">{d.status === 'revoked' ? <span className="pill n">Revoked</span> : <span className={`pill ${HEALTH[issue][1]}`}>{HEALTH[issue][0]}</span>}</td>
                    <td data-l="Enrolled" className="sub">{fmt(d.created_at)}</td>
                    <td data-l="Last seen" className="sub">{fmt(d.last_seen_at)}</td>
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      {isSuper && <button type="button" className="btn sm gh" aria-label={`Edit ${d.device_name}`} onClick={() => edit(d)}>Edit</button>}
                      {d.status === 'active' && <button type="button" className="btn sm d" onClick={() => revoke(d)}>Revoke</button>}
                      {isSuper && d.status === 'revoked' && <button type="button" className="btn sm d" onClick={() => remove(d)}><Icon name="trash" size={13} />Delete</button>}
                    </td>
                  </tr>
                );
              }) : <tr><td colSpan={6} className="empty">{devices.length ? 'No devices match.' : 'No enrolled devices yet. Approved computers appear here.'}</td></tr>}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}
