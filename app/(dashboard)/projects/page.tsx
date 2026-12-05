'use client';

// Projects (prototype pProjects): time by project and task. Time is matched
// from tracked app usage by app name or keyword (e.g. "chrome", "Code",
// "Illustrator"), optionally only for the project's members.
// Jira sync from the prototype isn't connected yet.

import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore } from '@/store/auth';
import { Icon, PageHead, hm, downloadText, toCsv, useUI } from '@/components/ui';
import { MigrationNote } from '@/components/portal';
import { useTimeDisplay } from '@/lib/useTimeDisplay';

type Task = { id: string; project_id: string; code: string | null; name: string; match_apps: string[]; min: number };
type Project = {
  id: string; name: string; client_name: string | null; client_id?: string | null; code: string | null; match_apps: string[]; member_ids: string[];
  totalMin: number; unassignedMin: number; tasks: Task[]; people: Array<{ id: string; name: string; min: number }>;
};
type Data = {
  migrated: boolean; start: string; end: string; today?: string; can: { c: boolean; u: boolean; d: boolean };
  projects: Project[]; topApps: Array<{ name: string; min: number }>; people: Array<{ id: string; name: string }>;
  /** Client accounts (Clients, Phase 5); empty before that migration, when the client is free text. */
  clients?: Array<{ id: string; name: string }>;
};

const RANGES = [['7 days', 6], ['14 days', 13], ['30 days', 29]] as const;
const addDays = (d: string, n: number) => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };

export default function ProjectsPage() {
  const td = useTimeDisplay();
  const short = (d: string) => td.day(d);
  const { token } = useAuthStore();
  const { modal, toast } = useUI();
  const [span, setSpan] = useState<number>(6);
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    if (!token) return;
    try {
      const end = data?.today;
      setData(await apiFetch<Data>(`/api/projects${end ? `?start=${addDays(end, -span)}&end=${end}` : ''}`, { token, expect: 'json' }));
      setError('');
    } catch (e: any) { setError(e?.message || 'Couldn’t load projects'); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, span]);
  useEffect(() => { void load(); }, [load]);

  const send = async (method: 'POST' | 'PATCH' | 'DELETE', body: object, done: string) => {
    try {
      await apiFetch('/api/projects', { token: token || undefined, method, expect: 'json', body: JSON.stringify(body) });
      toast(done);
      await load();
      return true;
    } catch (e: any) { toast(e?.message || 'Couldn’t save', 'warn'); return false; }
  };

  const appHint = data?.topApps.length ? `Most-used apps in this range: ${data.topApps.slice(0, 8).map((a) => a.name).join(', ')}` : 'App names as the desktop app reports them, e.g. chrome, Code, Illustrator';

  const projectModal = (p?: Project) => modal({
    title: p ? `Edit ${p.name}` : 'New project',
    body: (
      <>
        <div className="fld"><label htmlFor="np-n">Name</label><input id="np-n" className="in" name="name" defaultValue={p?.name} /></div>
        <div className="grid" style={{ gridTemplateColumns: '1fr 1fr', gap: 10 }}>
          {data?.clients?.length
            ? <div className="fld"><label htmlFor="np-c">Client</label><select id="np-c" className="in" name="clientId" defaultValue={p?.client_id || ''}>{data.clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}<option value="">Internal</option></select></div>
            : <div className="fld"><label htmlFor="np-c">Client</label><input id="np-c" className="in" name="clientName" defaultValue={p?.client_name || ''} placeholder="Internal" /></div>}
          <div className="fld"><label htmlFor="np-k">Code</label><input id="np-k" className="in mono" name="code" defaultValue={p?.code || ''} placeholder="e.g. OPS" /></div>
        </div>
        <div className="fld"><label htmlFor="np-a">Apps or keywords (comma separated)</label><input id="np-a" className="in" name="apps" defaultValue={p?.match_apps.join(', ')} placeholder="chrome, Code" />
          <span className="note">{appHint}</span></div>
        <div className="fld"><span className="note">Members (leave all unticked to count everyone)</span>
          <div style={{ maxHeight: 160, overflow: 'auto', display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4 }}>
            {data?.people.map((m) => <label key={m.id} className="row" style={{ gap: 6, fontSize: 13 }}><input type="checkbox" name={`m_${m.id}`} defaultChecked={!!p?.member_ids.includes(m.id)} />{m.name}</label>)}
          </div></div>
      </>
    ),
    ok: p ? 'Save' : 'Create',
    onOk: async (v) => {
      if (!v.name) { toast('Name the project', 'warn'); return false; }
      const memberIds = Object.keys(v).filter((k) => k.startsWith('m_') && v[k]).map((k) => k.slice(2));
      const body = { name: v.name, ...(data?.clients?.length ? { clientId: v.clientId || '' } : { clientName: v.clientName }), code: v.code, apps: String(v.apps || ''), memberIds };
      return (await send(p ? 'PATCH' : 'POST', p ? { id: p.id, ...body } : body, p ? 'Project saved' : `Project created: ${v.name}`)) ? undefined : false;
    },
  });

  const taskModal = (p: Project) => modal({
    title: `New task · ${p.name}`,
    body: (
      <>
        <div className="grid" style={{ gridTemplateColumns: '2fr 1fr', gap: 10 }}>
          <div className="fld"><label htmlFor="nt-n">Task name</label><input id="nt-n" className="in" name="name" /></div>
          <div className="fld"><label htmlFor="nt-k">Key</label><input id="nt-k" className="in mono" name="code" placeholder={p.code ? `${p.code}-1` : ''} /></div>
        </div>
        <div className="fld"><label htmlFor="nt-a">Apps or keywords for this task</label><input id="nt-a" className="in" name="apps" placeholder={p.match_apps[0] || ''} />
          <span className="note">Time in the project that matches goes to this task; the rest shows as “Other”.</span></div>
      </>
    ),
    ok: 'Add task',
    onOk: async (v) => {
      if (!v.name) { toast('Name the task', 'warn'); return false; }
      return (await send('POST', { projectId: p.id, task: { name: v.name, code: v.code, apps: String(v.apps || '') } }, `Task added to ${p.name}`)) ? undefined : false;
    },
  });

  const remove = (p: Project) => modal({
    title: `Delete ${p.name}?`,
    body: <p className="sub" style={{ margin: 0 }}>The project and its tasks are removed. Tracked time isn’t changed.</p>,
    ok: 'Delete', danger: true,
    onOk: async () => ((await send('DELETE', { id: p.id }, 'Project deleted')) ? undefined : false),
  });

  const csv = (p: Project) => downloadText(`${p.name.toLowerCase().replace(/\W+/g, '-')}-${data!.start}-to-${data!.end}.csv`, toCsv([
    ['Key', 'Task', 'Minutes'],
    ...p.tasks.map((t) => [t.code || '', t.name, t.min]),
    ...(p.unassignedMin ? [['', 'Other', p.unassignedMin]] : []),
    [], ['Person', '', 'Minutes'],
    ...p.people.map((x) => [x.name, '', x.min]),
  ]));

  if (!data) return error ? <div className="card empty">{error}</div> : <div className="empty">Loading projects… this reads every tracked day in the range.</div>;
  return (
    <>
      <PageHead sub={`Time by project and task · ${short(data.start)} – ${short(data.end)} · matched from tracked app usage`} title="Projects"
        right={<>
          {RANGES.map(([l, n]) => <button key={l} type="button" className={`btn sm${span === n ? ' p' : ''}`} onClick={() => setSpan(n)}>{l}</button>)}
          {data.can.c && data.migrated && <button type="button" className="btn p" onClick={() => projectModal()}><Icon name="plus" size={14} color="#0C0F14" />New project</button>}
        </>} />
      {!data.migrated && <MigrationNote file="migrations/20261205_workforce.sql" />}
      {!data.projects.length && data.migrated && (
        <div className="card empty">No projects yet. Create one and list the apps that belong to it; tracked time in those apps is added up here.{data.topApps.length ? ` Most-used apps: ${data.topApps.slice(0, 6).map((a) => `${a.name} (${hm(a.min)})`).join(', ')}.` : ''}</div>
      )}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(320px,1fr))', gap: 14 }}>
        {data.projects.map((p) => {
          const tot = Math.max(1, p.totalMin);
          const lines: Array<[string, string, number]> = [...p.tasks.map((t) => [t.code || '', t.name, t.min] as [string, string, number]), ...(p.unassignedMin ? [['', 'Other', p.unassignedMin] as [string, string, number]] : [])];
          return (
            <article key={p.id} className="card">
              <div className="hd">
                <div><h2>{p.name}</h2><div className="note">{p.client_name || 'Internal'}{p.code ? ` · ${p.code}` : ''} · {p.match_apps.join(', ')}{p.member_ids.length ? ` · ${p.member_ids.length} member${p.member_ids.length === 1 ? '' : 's'}` : ''}</div></div>
                <span className="mono">{hm(p.totalMin)}</span>
              </div>
              <div className="list">
                {lines.length ? lines.map(([k, n, m], i) => (
                  <div key={i} className="li">
                    <span className="mono note" style={{ width: 58 }}>{k}</span>
                    <span style={{ flex: 1 }}>{n}</span>
                    <span className="bar" style={{ width: 70 }}><i style={{ width: `${Math.round((m / tot) * 100)}%` }} /></span>
                    <span className="mono" style={{ fontSize: 12, width: 62, textAlign: 'right' }}>{hm(m)}</span>
                  </div>
                )) : <div className="empty">No matching time in this range.</div>}
                {p.people.length > 0 && <div className="li note" style={{ flexWrap: 'wrap' }}>Top: {p.people.slice(0, 4).map((x) => `${x.name} ${hm(x.min)}`).join(' · ')}</div>}
              </div>
              <div className="hd" style={{ borderTop: '1px solid var(--line-soft)', borderBottom: 0 }}>
                <div className="row" style={{ gap: 6 }}>
                  {data.can.c && <button type="button" className="btn sm" onClick={() => taskModal(p)}><Icon name="plus" size={12} />Task</button>}
                  <button type="button" className="btn sm" onClick={() => csv(p)}><Icon name="download" size={12} />CSV</button>
                </div>
                <div className="row" style={{ gap: 6 }}>
                  {data.can.u && <button type="button" className="btn sm gh" onClick={() => projectModal(p)}>Edit</button>}
                  {data.can.d && <button type="button" className="btn sm gh" onClick={() => remove(p)}><Icon name="trash" size={12} /></button>}
                </div>
              </div>
            </article>
          );
        })}
      </div>
      <div className="note">Jira sync isn’t connected yet; tasks are added here by hand.</div>
    </>
  );
}
