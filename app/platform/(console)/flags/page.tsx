'use client';

// Feature flags (prototype pFlags): roll features out tenant by tenant.
// Each cell is on/off for one tenant; "All" turns a flag on or off everywhere.

import { useCallback, useEffect, useState } from 'react';
import { Card, Check, Empty, Icon, Note, PageHead, initials, useUI } from '@/components/ui';
import { pfetch } from '@/lib/platform/client';

type Flag = { key: string; name: string; description: string | null; default_enabled: boolean };
type Override = { flag_key: string; workspace_id: string; enabled: boolean };
type Tenant = { id: string; name: string; plan: string | null; is_platform_home: boolean };
type Data = { flags: Flag[]; overrides: Override[]; tenants: Tenant[] };

export default function FlagsPage() {
  const { modal, toast } = useUI();
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(() => { pfetch<Data>('/api/platform/flags').then(setData).catch((e) => setError(e.message)); }, []);
  useEffect(load, [load]);

  const patch = async (key: string, body: Record<string, unknown>, done?: string) => {
    try { await pfetch(`/api/platform/flags/${encodeURIComponent(key)}`, { method: 'PATCH', json: body }); if (done) toast(done); }
    catch (e: any) { toast(e.message, 'warn'); }
    load();
  };

  const create = () => modal({
    title: 'New feature flag',
    body: (
      <>
        <div className="fld"><label htmlFor="ff-n">Feature name</label><input id="ff-n" className="in" name="name" placeholder="e.g. Weekly AI digest" autoFocus /></div>
        <div className="fld"><label htmlFor="ff-d">What it controls (optional)</label><input id="ff-d" className="in" name="description" /></div>
        <label className="row" style={{ gap: 8, fontSize: 13 }}><input type="checkbox" name="onForHome" defaultChecked /> Turn it on for your own company first</label>
      </>
    ),
    ok: 'Create flag',
    onOk: async (v) => {
      if (!String(v.name || '').trim()) { toast('Give the flag a name', 'warn'); return false; }
      try { await pfetch('/api/platform/flags', { method: 'POST', json: { name: v.name, description: v.description, onForHome: !!v.onForHome } }); toast(`Created ${v.name}`); load(); }
      catch (e: any) { toast(e.message, 'warn'); return false; }
    },
  });

  const archive = (f: Flag) => modal({
    title: `Archive ${f.name}?`,
    body: <p className="sub" style={{ margin: 0 }}>It disappears from this list and counts as off for every tenant. Code that still checks it will see it off.</p>,
    ok: 'Archive', danger: true,
    onOk: () => { void patch(f.key, { archive: true }, `Archived ${f.name}`); },
  });

  if (error) return <Card pad><span role="alert">{error}</span></Card>;
  if (!data) return <Empty>Loading flags…</Empty>;
  const { flags, tenants } = data;
  const on = (f: Flag, t: Tenant) => {
    const o = data.overrides.find((x) => x.flag_key === f.key && x.workspace_id === t.id);
    return o ? o.enabled : f.default_enabled;
  };

  return (
    <>
      <PageHead sub="Roll features out tenant by tenant" title="Feature flags"
        right={<button type="button" className="btn p" onClick={create}><Icon name="plus" size={14} color="#0C0F14" />New flag</button>} />
      <Card style={{ overflow: 'hidden' }}>
        {flags.length === 0 ? <Empty>No flags yet. Create one to roll a feature out to a few tenants first.</Empty> : (
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th>Feature</th>
                  {tenants.map((t) => <th key={t.id} style={{ textAlign: 'center', minWidth: 76 }} title={t.name}>{initials(t.name)}</th>)}
                  <th style={{ textAlign: 'right' }}>Rollout</th>
                </tr>
              </thead>
              <tbody>
                {flags.map((f) => {
                  const count = tenants.filter((t) => on(f, t)).length;
                  const all = count === tenants.length;
                  return (
                    <tr key={f.key}>
                      <td>
                        <b style={{ fontWeight: 500 }}>{f.name}</b>
                        <div className="note">{count} of {tenants.length} tenants · <span className="mono">{f.key}</span></div>
                        {f.description && <div className="note">{f.description}</div>}
                      </td>
                      {tenants.map((t) => (
                        <td key={t.id} style={{ textAlign: 'center' }}>
                          <Check on={on(f, t)} label={`${f.name} for ${t.name}`} onChange={(v) => void patch(f.key, { workspaceId: t.id, enabled: v })} />
                        </td>
                      ))}
                      <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                        <button type="button" className="btn sm" onClick={() => void patch(f.key, { all: !all }, `${f.name}: ${all ? 'off' : 'on'} for every tenant`)}>{all ? 'All off' : 'All on'}</button>
                        <button type="button" className="btn sm gh" onClick={() => archive(f)}>Archive</button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      <Note>Flags are stored and readable from code now (<span className="mono">isFlagOn(key, workspaceId)</span>). No tenant feature checks a flag yet; each new feature wires its own when it ships.</Note>
    </>
  );
}
