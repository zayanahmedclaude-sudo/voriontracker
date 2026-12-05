'use client';

// Teams (prototype pTeams), on the departments API. Members come from the
// users list; activity is today's average from the team report.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore } from '@/store/auth';
import { canManageUsers, canViewDepartmentManagement, isAgentTrackedRole, normalizeRole } from '@/lib/roles';
import { Chips, Icon, initials, useUI } from '@/components/ui';
import { useTeam } from '@/lib/useTeam';

type Dept = { id: string; name: string; description: string | null };
type Person = { id: string; name: string; department_id?: string | null; role?: string; account_status?: string | null };
type Filter = 'All' | 'With members' | 'Empty';
const TONES = [['var(--daylight-soft)', 'var(--daylight-text)'], ['var(--info-soft)', 'var(--info)'], ['var(--warning-soft)', 'var(--warning)'], ['var(--dusk-soft)', 'var(--dusk)'], ['var(--success-soft)', 'var(--success)']];

export default function TeamsPage() {
  const { token, user } = useAuthStore();
  const router = useRouter();
  const { modal, toast } = useUI();
  const role = normalizeRole(user?.role);
  const canManage = canManageUsers(role);
  const canDelete = role === 'superadmin';
  const canView = canViewDepartmentManagement(role);
  const [depts, setDepts] = useState<Dept[]>([]);
  const [people, setPeople] = useState<Person[]>([]);
  const [filter, setFilter] = useState<Filter>('All');
  const [loading, setLoading] = useState(true);
  const { rows } = useTeam();
  const actById = useMemo(() => new Map(rows.map((r) => [r.id, r.avg_activity_pct])), [rows]);

  const load = useCallback(async () => {
    if (!token) return;
    try {
      const [d, u] = await Promise.all([
        apiFetch<Dept[]>('/api/departments', { token, expect: 'json' }),
        apiFetch<Person[]>('/api/users', { token, expect: 'json' }).catch(() => []),
      ]);
      setDepts(Array.isArray(d) ? d : []);
      setPeople((Array.isArray(u) ? u : []).filter((p) => (p.account_status || 'active') === 'active' && (!p.role || isAgentTrackedRole(normalizeRole(p.role)))));
    } finally { setLoading(false); }
  }, [token]);
  useEffect(() => { void load(); }, [load]);

  const members = (d: Dept) => people.filter((p) => p.department_id === d.id);
  const list = depts.filter((d) => filter === 'All' || (filter === 'Empty' ? !members(d).length : members(d).length));

  const call = (method: string, body?: unknown, query = '') =>
    apiFetch(`/api/departments${query}`, { token: token || undefined, method, body: body ? JSON.stringify(body) : undefined, expect: 'json' });

  const edit = (d?: Dept) => modal({
    title: d ? `Edit ${d.name}` : 'New team',
    body: (
      <>
        <div className="fld"><label htmlFor="t-n">Team name</label><input id="t-n" className="in" name="name" defaultValue={d?.name} placeholder="e.g. Customer Success" /></div>
        <div className="fld"><label htmlFor="t-d">Description</label><input id="t-d" className="in" name="desc" defaultValue={d?.description || ''} placeholder="What this team does" /></div>
      </>
    ),
    ok: d ? 'Save' : 'Create team',
    onOk: async (v) => {
      const name = String(v.name || '');
      if (!name) { toast('Give the team a name', 'warn'); return false; }
      try {
        await call(d ? 'PATCH' : 'POST', { id: d?.id, name, description: String(v.desc || '') });
        toast(d ? `Updated team: ${name}` : `Created team: ${name}`);
        await load();
      } catch (e: any) { toast(e?.message || 'Couldn’t save the team', 'warn'); return false; }
    },
  });

  const remove = (d: Dept) => {
    const n = members(d).length;
    if (n) { toast(`Move ${n} ${n === 1 ? 'person' : 'people'} out of ${d.name} before deleting it`, 'warn'); return; }
    modal({
      title: `Delete ${d.name}?`,
      body: <p className="sub" style={{ margin: 0 }}>The team has no active members. Its policy overrides are removed too.</p>,
      ok: 'Delete team', danger: true,
      onOk: async () => {
        try { await call('DELETE', undefined, `?id=${encodeURIComponent(d.id)}`); toast(`Deleted team: ${d.name}`); await load(); }
        catch (e: any) { toast(e?.message || 'Couldn’t delete the team', 'warn'); return false; }
      },
    });
  };

  if (!canView) return <div className="card empty">Your role can’t see teams.</div>;

  return (
    <>
      <div className="ph">
        <div><div className="sub">{depts.length} teams · {people.length} active people</div><h1>Teams</h1></div>
        {canManage && <div className="row"><button type="button" className="btn p" onClick={() => edit()}><Icon name="plus" size={14} color="#0C0F14" />New team</button></div>}
      </div>

      <Chips value={filter} onChange={setFilter} options={[['All', depts.length], ['With members', depts.filter((d) => members(d).length).length], ['Empty', depts.filter((d) => !members(d).length).length]] as const} />

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(270px,1fr))', gap: 14 }}>
        {loading ? <div className="card empty">Loading…</div> : list.length ? list.map((d, k) => {
          const m = members(d);
          const acts = m.map((p) => actById.get(p.id)).filter((v): v is number => v != null && Number.isFinite(v));
          const avg = acts.length ? Math.round(acts.reduce((a, v) => a + v, 0) / acts.length) : null;
          const [bg, fg] = TONES[k % TONES.length];
          return (
            <article key={d.id} className="card pad" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div className="row" style={{ flexWrap: 'nowrap', alignItems: 'flex-start', gap: 12 }}>
                <span style={{ width: 40, height: 40, borderRadius: 10, display: 'grid', placeItems: 'center', fontSize: 12.5, fontWeight: 700, flex: 'none', background: bg, color: fg }}>{initials(d.name)}</span>
                <div style={{ flex: 1 }}>
                  <div className="disp" style={{ fontSize: 15, fontWeight: 600 }}>{d.name}</div>
                  <div className="note">{d.description || 'No description'}</div>
                </div>
                {canManage && <button type="button" className="btn sm gh" onClick={() => edit(d)} aria-label={`Edit ${d.name}`}>Edit</button>}
              </div>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <div className="row" style={{ gap: 0, paddingLeft: 6 }}>
                  {m.slice(0, 4).map((p) => (
                    <span key={p.id} className="av" title={p.name} style={{ width: 26, height: 26, fontSize: 10, border: '2px solid var(--s1)', marginLeft: -6 }}>{initials(p.name)}</span>
                  ))}
                  <span className="sub" style={{ marginLeft: 8 }}>{m.length ? `${m.length} ${m.length === 1 ? 'person' : 'people'}` : 'No members yet'}</span>
                </div>
                {avg != null && <span className="mono" style={{ fontSize: 12, color: avg > 70 ? 'var(--lime)' : 'var(--amber)' }}>{avg}% activity</span>}
              </div>
              <div className="row" style={{ borderTop: '1px solid var(--line-soft)', paddingTop: 12 }}>
                <button type="button" className="btn sm" style={{ flex: 1 }} onClick={() => router.push(`/people?department=${encodeURIComponent(d.id)}`)}>View people</button>
                <button type="button" className="btn sm" style={{ flex: 1 }} onClick={() => router.push('/policies')}>Policies</button>
                {canDelete && <button type="button" className="btn sm d" onClick={() => remove(d)} aria-label={`Delete ${d.name}`}><Icon name="trash" size={14} /></button>}
              </div>
            </article>
          );
        }) : <div className="card empty">{filter === 'Empty' ? 'Every team has members.' : 'No teams yet.'}</div>}
      </div>
    </>
  );
}
