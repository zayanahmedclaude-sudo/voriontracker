'use client';

// Messages (prototype pMeInbox): messages addressed to me, with replies.

import { useEffect } from 'react';
import { apiFetch } from '@/lib/api-client';
import { useAccess } from '@/lib/useAccess';
import { useTimeDisplay } from '@/lib/useTimeDisplay';
import { PageHead, initials, useUI } from '@/components/ui';
import { usePortal } from '@/components/portal';

type Msg = { id: string; type: string; title: string; body: string; from: string | null; canReply: boolean; read: boolean; at: string };

export default function InboxPage() {
  const { data, error, loading, reload, token } = usePortal<Msg[]>('/api/me/messages');
  const { refresh } = useAccess();
  const { modal, toast } = useUI();
  const td = useTimeDisplay();
  const list = data || [];
  const unread = list.filter((m) => !m.read).length;

  // Opening the inbox marks everything read (as in the prototype).
  useEffect(() => {
    if (!token || !unread) return;
    apiFetch('/api/me/messages', { token, method: 'PATCH', expect: 'json', body: JSON.stringify({ all: true }) })
      .then(() => refresh()).catch(() => {});
  }, [token, unread, refresh]);

  const reply = (m: Msg) => modal({
    title: `Reply to ${m.from || 'sender'}`,
    body: <div className="fld"><label htmlFor="rp-b">Message</label><textarea id="rp-b" className="in" name="body" rows={4} style={{ height: 'auto', padding: 10 }} /></div>,
    ok: 'Send',
    onOk: async (v) => {
      if (!String(v.body || '').trim()) return false;
      try {
        await apiFetch('/api/me/messages', { token: token || undefined, method: 'POST', expect: 'json', body: JSON.stringify({ replyTo: m.id, body: v.body }) });
        toast(`Reply sent to ${m.from || 'the sender'}`);
        void reload();
      } catch (e: any) { toast(e?.message || 'Couldn’t send the reply', 'warn'); return false; }
    },
  });

  if (loading && !data) return <div className="empty">Loading messages…</div>;
  return (
    <>
      <PageHead sub={`${list.length} message${list.length === 1 ? '' : 's'}`} title="Messages" />
      {error ? <div className="empty card">{error}</div> : (
        <section className="card">
          <div className="list">
            {list.length ? list.map((m) => {
              const from = m.from || 'HourKeepr';
              return (
                <div className="li" key={m.id} style={{ alignItems: 'flex-start', ...(m.read ? {} : { background: 'rgba(212,246,90,.04)' }) }}>
                  <span className="av">{initials(from)}</span>
                  <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <div>
                      <b style={{ fontWeight: 600 }}>{from}</b>{' '}
                      <span className="note">{td.dateTime(m.at)}</span>
                      {!m.read && <span className="pill l" style={{ marginLeft: 8 }}>New</span>}
                    </div>
                    {m.title && m.body && !m.title.startsWith('Message from') && <div style={{ fontWeight: 500 }}>{m.title}</div>}
                    <div style={{ color: '#D5DAE3' }}>{m.body || m.title}</div>
                  </div>
                  {m.canReply && <button type="button" className="btn sm" onClick={() => reply(m)}>Reply</button>}
                </div>
              );
            }) : <div className="empty">No messages yet. Messages from your admins show up here and on your computer.</div>}
          </div>
        </section>
      )}
    </>
  );
}
