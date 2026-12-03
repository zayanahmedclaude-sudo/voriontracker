'use client';

// Settings → Tracking → AI tools: the maintainable list of AI tools the
// desktop app recognises (websites, tab title keywords, app names) and their
// status. Usage itself is on /ai-usage. Built-in tools can be edited or
// blocked but not deleted. Before migrations/20261212_insights.sql is applied
// it shows "migration needed".

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore } from '@/store/auth';
import { useAccess } from '@/lib/useAccess';
import { Icon, Pill, useUI, type ModalValues, type Tone } from '@/components/ui';

export type AiToolStatus = 'approved' | 'not_reviewed' | 'blocked';
export type AiToolRow = {
  id: string; name: string; domains: string[]; titleKeywords: string[]; appNames: string[];
  status: AiToolStatus; builtin: boolean;
};

export const AI_STATUS: Record<AiToolStatus, [string, Tone]> = {
  approved: ['Approved', 'g'], not_reviewed: ['Not reviewed', 'a'], blocked: ['Blocked', 'r'],
};

const list = (v: unknown) => String(v ?? '').split(/[,\n]/).map((s) => s.trim()).filter(Boolean);

/** Modal fields for adding or editing a tool (names: name, domains, titles, apps). */
export function AiToolFields({ tool, idp = 'ait' }: { tool?: AiToolRow; idp?: string }) {
  return (
    <>
      <div className="fld"><label htmlFor={`${idp}-n`}>Name</label>
        <input id={`${idp}-n`} className="in" name="name" maxLength={80} defaultValue={tool?.name} placeholder="e.g. Perplexity" /></div>
      <div className="fld"><label htmlFor={`${idp}-d`}>Websites</label>
        <input id={`${idp}-d`} className="in mono" name="domains" defaultValue={tool?.domains.join(', ')} placeholder="e.g. perplexity.ai, www.perplexity.ai" />
        <span className="note">Comma-separated, without https://. Blocking the tool blocks these sites.</span></div>
      <div className="fld"><label htmlFor={`${idp}-t`}>Tab title keywords</label>
        <input id={`${idp}-t`} className="in" name="titles" defaultValue={tool?.titleKeywords.join(', ')} placeholder="e.g. perplexity" />
        <span className="note">A browser tab counts when part of its title (split on “ - ”, “ | ”) equals one of these. Leave empty to use the name.</span></div>
      <div className="fld"><label htmlFor={`${idp}-a`}>Desktop app names</label>
        <input id={`${idp}-a`} className="in mono" name="apps" defaultValue={tool?.appNames.join(', ')} placeholder="e.g. chatgpt" />
        <span className="note">Process names without .exe. Up to 20 entries in each list.</span></div>
    </>
  );
}

export const aiToolPayload = (v: ModalValues) => ({
  name: String(v.name || ''), domains: list(v.domains), titleKeywords: list(v.titles), appNames: list(v.apps),
});

/** Shared add / edit / status / delete calls for the tool list. */
export function useAiToolActions(reload: () => void | Promise<void>) {
  const { token } = useAuthStore();
  const { modal, toast } = useUI();

  const send = useCallback(async (method: 'POST' | 'PATCH' | 'DELETE', body: object | null, done: string, path = '/api/ai-usage/tools') => {
    try {
      const r = await apiFetch<any>(path, { token: token || undefined, method, expect: 'json', body: body ? JSON.stringify(body) : undefined });
      if (r?.blockError) toast(r.blockError, 'warn');
      else toast(done + (r?.blocks?.skipped?.length ? ` (${r.blocks.skipped.join(', ')} already blocked)` : ''));
      await reload();
      return true;
    } catch (e: any) { toast(e?.message || 'Couldn’t save', 'warn'); return false; }
  }, [token, toast, reload]);

  const add = useCallback(() => modal({
    title: 'Add an AI tool',
    body: <AiToolFields />,
    ok: 'Add',
    onOk: async (v) => {
      if (!v.name) { toast('Name the tool', 'warn'); return false; }
      return (await send('POST', aiToolPayload(v), `Tracking ${v.name}`)) ? undefined : false;
    },
  }), [modal, send, toast]);

  const edit = useCallback((t: AiToolRow) => modal({
    title: `Edit ${t.name}`,
    body: <AiToolFields tool={t} idp={`ait-${t.id.slice(0, 6)}`} />,
    ok: 'Save',
    onOk: async (v) => {
      if (!v.name) { toast('Name the tool', 'warn'); return false; }
      const p = aiToolPayload(v);
      if (!p.titleKeywords.length && !p.appNames.length) p.titleKeywords = [p.name.toLowerCase()];
      return (await send('PATCH', { id: t.id, ...p }, `${p.name} saved`)) ? undefined : false;
    },
  }), [modal, send, toast]);

  const setStatus = useCallback((t: AiToolRow, status: AiToolStatus) => {
    const apply = () => send('PATCH', { id: t.id, status },
      status === 'blocked' ? `${t.name}: blocked${t.domains.length ? ' (added to website blocks)' : ''}` : `${t.name}: ${AI_STATUS[status][0].toLowerCase()}`);
    if (status !== 'blocked') return void apply();
    modal({
      title: `Block ${t.name}?`,
      body: (
        <p className="sub" style={{ margin: 0 }}>
          {t.domains.length
            ? <>These websites are blocked for all departments: <span className="mono">{t.domains.join(', ')}</span>. Unblocking removes the blocks this tool added.</>
            : 'This tool has no websites, so nothing is added to website blocks. It is marked as blocked in AI tool usage.'}
        </p>
      ),
      ok: 'Block', danger: true,
      onOk: async () => ((await apply()) ? undefined : false),
    });
  }, [modal, send]);

  const remove = useCallback((t: AiToolRow) => modal({
    title: `Delete ${t.name}?`,
    body: <p className="sub" style={{ margin: 0 }}>The tool and its recorded time are removed{t.status === 'blocked' ? ', and so are the website blocks it added' : ''}.</p>,
    ok: 'Delete', danger: true,
    onOk: async () => ((await send('DELETE', null, `${t.name} deleted`, `/api/ai-usage/tools?id=${encodeURIComponent(t.id)}`)) ? undefined : false),
  }), [modal, send]);

  return { add, edit, setStatus, remove };
}

export default function AiToolsSettings() {
  const { token } = useAuthStore();
  const { can } = useAccess();
  const [data, setData] = useState<{ migrated: boolean; tools: AiToolRow[]; can: { c: boolean; u: boolean } } | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    if (!token) return;
    try {
      setData(await apiFetch(`/api/ai-usage/tools`, { token, expect: 'json' }));
      setError('');
    } catch (e: any) { setError(e?.message || 'Couldn’t load AI tools'); }
  }, [token]);
  useEffect(() => { if (can('aiusage', 'r')) void load(); }, [load, can]);
  const act = useAiToolActions(load);

  if (!can('aiusage', 'r')) return null;
  const canC = !!data?.can.c && can('aiusage', 'c');
  const canU = !!data?.can.u && can('aiusage', 'u');
  return (
    <section className="card">
      <div className="hd">
        <div><h2>AI tools</h2><div className="note">Tools the desktop app recognises. Only tool names and time are recorded, never prompts or answers.</div></div>
        <div className="row">
          <Link className="btn sm" href="/ai-usage"><Icon name="chart" size={12} />AI tool usage</Link>
          {canC && data?.migrated && <button type="button" className="btn sm p" onClick={act.add}><Icon name="plus" size={12} color="#0C0F14" />Add tool</button>}
        </div>
      </div>
      {error && <div className="empty">{error}</div>}
      {!error && !data && <div className="empty">Loading AI tools…</div>}
      {data && !data.migrated && (
        <div className="row" style={{ gap: 12, padding: '12px 16px' }}>
          <span className="pill a">Migration needed</span>
          <span className="sub" style={{ flex: 1 }}>The AI tool list needs <span className="mono">migrations/20261212_insights.sql</span> applied to the database.</span>
        </div>
      )}
      {data?.migrated && (
        <div className="list">
          {data.tools.map((t) => (
            <div key={t.id} className="li" style={{ alignItems: 'flex-start' }}>
              <div style={{ flex: '1 1 260px', display: 'flex', flexDirection: 'column', gap: 3 }}>
                <div><b style={{ fontWeight: 500 }}>{t.name}</b>{t.builtin && <span className="note"> · built in</span>}</div>
                {t.domains.length > 0 && <div className="mono note">{t.domains.join(', ')}</div>}
                <div className="note">
                  {t.titleKeywords.length ? <>Titles: {t.titleKeywords.join(', ')}</> : null}
                  {t.titleKeywords.length && t.appNames.length ? ' · ' : ''}
                  {t.appNames.length ? <>Apps: <span className="mono">{t.appNames.join(', ')}</span></> : null}
                </div>
              </div>
              <Pill tone={AI_STATUS[t.status][1]}>{AI_STATUS[t.status][0]}</Pill>
              {canU && <button type="button" className="btn sm" onClick={() => act.edit(t)}>Edit</button>}
              {canU && !t.builtin && (
                <button type="button" className="btn sm gh" aria-label={`Delete ${t.name}`} onClick={() => act.remove(t)}><Icon name="trash" size={12} /></button>
              )}
            </div>
          ))}
          {!data.tools.length && <div className="empty">No AI tools on the list yet.</div>}
        </div>
      )}
    </section>
  );
}
