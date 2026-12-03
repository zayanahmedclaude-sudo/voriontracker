'use client';

// Announcements (prototype pAnnounce): tell every company, a plan, or one
// tenant what's new. Shown as an in-app banner; email comes later.

import { useCallback, useEffect, useState } from 'react';
import { Card, Empty, Note, PageHead, Pill, useUI } from '@/components/ui';
import { fmtWhen, pfetch } from '@/lib/platform/client';

type Item = {
  id: string; title: string; body: string; audience_type: 'all' | 'plan' | 'tenant'; audience_value: string | null; tone: 'info' | 'warning';
  starts_at: string; ends_at: string | null; retracted_at: string | null; created_at: string; created_by_name: string | null; tenant_name: string | null; live: boolean;
};
type Data = { items: Item[]; tenants: Array<{ id: string; name: string }>; plans: string[]; canPublish: boolean };
const EMPTY = { title: '', body: '', audience: 'all', tone: 'info', endsAt: '' };

export default function AnnouncementsPage() {
  const { modal, toast } = useUI();
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState('');
  const [d, setD] = useState(EMPTY);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => { pfetch<Data>('/api/platform/announcements').then(setData).catch((e) => setError(e.message)); }, []);
  useEffect(load, [load]);

  const audienceLabel = (a: Item) => (a.audience_type === 'all' ? 'All tenants' : a.audience_type === 'plan' ? `${a.audience_value} plan` : a.tenant_name || 'One tenant');

  const publish = async () => {
    if (!d.title.trim() || !d.body.trim()) { toast('Add a title and a message', 'warn'); return; }
    setBusy(true);
    try {
      await pfetch('/api/platform/announcements', { method: 'POST', json: { ...d, endsAt: d.endsAt ? `${d.endsAt}T23:59:59Z` : null } });
      toast('Announcement published'); setD(EMPTY); load();
    } catch (e: any) { toast(e.message, 'warn'); } finally { setBusy(false); }
  };

  const retract = (a: Item) => modal({
    title: `Retract “${a.title}”?`,
    body: <p className="sub" style={{ margin: 0 }}>It stops showing right away. It stays in this list as retracted.</p>,
    ok: 'Retract', danger: true,
    onOk: async () => {
      try { await pfetch(`/api/platform/announcements/${a.id}`, { method: 'DELETE' }); toast('Retracted'); load(); }
      catch (e: any) { toast(e.message, 'warn'); return false; }
    },
  });

  if (error) return <Card pad><span role="alert">{error}</span></Card>;
  if (!data) return <Empty>Loading…</Empty>;
  const ro = !data.canPublish;
  const live = data.items.filter((a) => a.live);
  const past = data.items.filter((a) => !a.live);

  return (
    <>
      <PageHead sub="Tell every company, or just some, what’s new" title="Announcements" />
      <div className="grid">
        <Card pad className="span2" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <h2>New announcement</h2>
          <div className="fld"><label htmlFor="an-t">Title</label>
            <input id="an-t" className="in" disabled={ro} value={d.title} maxLength={120} onChange={(e) => setD({ ...d, title: e.target.value })} placeholder="e.g. Scheduled maintenance on Sunday" /></div>
          <div className="fld"><label htmlFor="an-b">Message</label>
            <textarea id="an-b" className="in" rows={3} disabled={ro} value={d.body} maxLength={1000} onChange={(e) => setD({ ...d, body: e.target.value })} /></div>
          <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit,minmax(180px,1fr))', gap: 10 }}>
            <div className="fld"><label htmlFor="an-to">Audience</label>
              <select id="an-to" className="in" disabled={ro} value={d.audience} onChange={(e) => setD({ ...d, audience: e.target.value })}>
                <option value="all">All tenants</option>
                {data.plans.map((p) => <option key={p} value={`plan:${p}`}>{p} plan</option>)}
                {data.tenants.map((t) => <option key={t.id} value={`tenant:${t.id}`}>{t.name}</option>)}
              </select></div>
            <div className="fld"><label htmlFor="an-tone">Style</label>
              <select id="an-tone" className="in" disabled={ro} value={d.tone} onChange={(e) => setD({ ...d, tone: e.target.value })}>
                <option value="info">Information</option><option value="warning">Warning</option>
              </select></div>
            <div className="fld"><label htmlFor="an-end">Stop showing after (optional)</label>
              <input id="an-end" className="in" type="date" disabled={ro} value={d.endsAt} onChange={(e) => setD({ ...d, endsAt: e.target.value })} /></div>
          </div>
          <Note>Shown as a banner in the web app. Email delivery comes later.</Note>
          {ro ? <Note>Your staff role can read announcements but not publish them (needs Support sessions).</Note>
            : <button type="button" className="btn p" style={{ alignSelf: 'flex-start' }} disabled={busy} onClick={() => void publish()}>{busy ? 'Publishing…' : 'Publish'}</button>}
        </Card>

        <Card title="Showing now" right={<span className="note">{live.length}</span>}>
          {live.length ? (
            <div className="list">
              {live.map((a) => (
                <div className="li" key={a.id} style={{ alignItems: 'flex-start' }}>
                  <div style={{ flex: 1 }}>
                    <b style={{ fontWeight: 500 }}>{a.title}</b> {a.tone === 'warning' && <Pill tone="a">Warning</Pill>}
                    <div className="sub">{a.body}</div>
                    <div className="note">{audienceLabel(a)} · {a.created_by_name || 'Staff'} · {fmtWhen(a.created_at)}{a.ends_at ? ` · until ${fmtWhen(a.ends_at)}` : ''}</div>
                  </div>
                  {!ro && <button type="button" className="btn sm d" onClick={() => retract(a)}>Retract</button>}
                </div>
              ))}
            </div>
          ) : <Empty>Nothing is showing.</Empty>}
        </Card>
      </div>
      {past.length > 0 && (
        <Card title="Earlier" right={<span className="note">{past.length}</span>}>
          <div className="list">
            {past.map((a) => (
              <div className="li" key={a.id} style={{ opacity: 0.7 }}>
                <span style={{ flex: 1 }}><b style={{ fontWeight: 500 }}>{a.title}</b><span className="note" style={{ display: 'block' }}>{audienceLabel(a)} · {fmtWhen(a.created_at)}</span></span>
                <Pill tone="n">{a.retracted_at ? 'Retracted' : 'Ended'}</Pill>
              </div>
            ))}
          </div>
        </Card>
      )}
    </>
  );
}
