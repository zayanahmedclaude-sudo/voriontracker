'use client';

// Platform audit (prototype pPAudit): every staff sign-in, support session,
// plan change and flag, across all tenants. Append-only in the database.

import { useCallback, useEffect, useRef, useState } from 'react';
import { Card, Empty, Icon, PageHead, downloadText, toCsv, useUI } from '@/components/ui';
import { fmtWhen, pfetch } from '@/lib/platform/client';

type Ev = { id: string; at: string; actor_label: string; action: string; workspace_name: string | null; ip: string | null };

const dot = (a: string) => (/support/i.test(a) ? 'var(--vio)' : /suspend|delet|remov|fail/i.test(a) ? 'var(--red)' : 'var(--lime)');

export default function PlatformAuditPage() {
  const { toast } = useUI();
  const [q, setQ] = useState('');
  const [events, setEvents] = useState<Ev[] | null>(null);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();

  const load = useCallback(async (query: string, before?: string) => {
    setBusy(true);
    try {
      const d = await pfetch<{ events: Ev[]; more: boolean }>(`/api/platform/audit?q=${encodeURIComponent(query)}${before ? `&before=${before}` : ''}`);
      setEvents((cur) => (before && cur ? [...cur, ...d.events] : d.events));
      setMore(d.more);
    } catch (e: any) { toast(e.message, 'warn'); } finally { setBusy(false); }
  }, [toast]);

  useEffect(() => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void load(q), q ? 250 : 0);
    return () => clearTimeout(timer.current);
  }, [q, load]);

  const exportCsv = () => {
    if (!events?.length) return;
    downloadText('platform-audit.csv', toCsv([['Event', 'By', 'Tenant', 'When', 'IP'], ...events.map((e) => [e.action, e.actor_label, e.workspace_name || '', e.at, e.ip || ''])]));
  };

  return (
    <>
      <PageHead sub="Every support session, plan change and flag, across all tenants" title="Platform audit"
        right={(
          <>
            <label htmlFor="paq" className="sr">Search audit</label>
            <input id="paq" className="in" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search events" style={{ width: 220 }} />
            <button type="button" className="btn" onClick={exportCsv} disabled={!events?.length}><Icon name="download" size={14} />Export</button>
          </>
        )} />
      <Card>
        {events === null ? <Empty>Loading…</Empty> : events.length === 0 ? <Empty>{q ? 'No events match.' : 'Nothing recorded yet.'}</Empty> : (
          <div className="list">
            {events.map((e) => (
              <div className="li" key={e.id}>
                <span className="dot" style={{ background: dot(e.action) }} />
                <span style={{ flex: 1, fontSize: 13.5 }}>{e.action}{e.workspace_name && <span className="note"> · {e.workspace_name}</span>}</span>
                <span className="sub">{e.actor_label}</span>
                <span className="mono note" title={e.ip || undefined}>{fmtWhen(e.at)}</span>
              </div>
            ))}
          </div>
        )}
        {more && (
          <div className="pad" style={{ display: 'flex', justifyContent: 'center' }}>
            <button type="button" className="btn sm" disabled={busy} onClick={() => void load(q, events?.[events.length - 1]?.id)}>{busy ? 'Loading…' : 'Load older events'}</button>
          </div>
        )}
      </Card>
    </>
  );
}
