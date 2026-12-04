'use client';

// Settings → Security: HourKeepr support access requests for this company.
// Super admins and admins approve or deny them; approved access can be ended
// at any time. Nothing from HourKeepr opens the workspace without approval,
// except break-glass in an emergency (read-only, 1 hour, shown here).

import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore } from '@/store/auth';
import { useUI } from '@/components/ui';

type Req = {
  id: string; staff_name: string; reason: string; scope: 'read' | 'full'; duration_min: number; state: string; break_glass: boolean;
  requested_at: string; decided_by_name: string | null; expires_at: string | null; ended_by: string | null; opened_count: number;
};
const human = (m: number) => (m >= 60 ? `${m / 60} hour${m === 60 ? '' : 's'}` : `${m} minutes`);
const when = (v: string | null) => (v ? new Date(v).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');

export function SupportAccessCard() {
  const { token } = useAuthStore();
  const { toast, modal } = useUI();
  const [rows, setRows] = useState<Req[] | null>(null);
  const [asSupport, setAsSupport] = useState(false);

  const load = useCallback(() => {
    if (!token) return;
    apiFetch<{ requests: Req[]; viewingAsSupport: boolean }>('/api/support-access', { token, expect: 'json' })
      .then((d) => { setRows(d.requests); setAsSupport(d.viewingAsSupport); }).catch(() => setRows([]));
  }, [token]);
  useEffect(load, [load]);

  const act = async (r: Req, action: 'approve' | 'deny' | 'end') => {
    try {
      const res = await apiFetch<Response>('/api/support-access', { token: token || undefined, method: 'POST', body: JSON.stringify({ id: r.id, action }) });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) { toast(j.error || 'Couldn’t update', 'warn'); return; }
      toast(action === 'approve' ? `Approved for ${human(r.duration_min)}` : action === 'deny' ? 'Request denied' : 'Support access ended');
      load();
    } catch { toast('Network error', 'warn'); }
  };
  const approve = (r: Req) => modal({
    title: `Let HourKeepr support into your workspace?`,
    body: <p className="sub" style={{ margin: 0 }}>{r.staff_name} gets {r.scope === 'full' ? 'full access (can change settings)' : 'read-only access'} for {human(r.duration_min)}, starting now. Reason: {r.reason}. You can end it any time here.</p>,
    ok: 'Approve',
    onOk: async () => { await act(r, 'approve'); },
  });

  if (!rows) return null;
  const open = rows.filter((r) => r.state === 'pending' || r.state === 'approved');
  return (
    <section className="card pad" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div><h2>HourKeepr support access</h2><div className="sub">HourKeepr staff can open your workspace only after you approve, for the time you approve. Every visit is logged.</div></div>
      {asSupport && <div className="note">You’re viewing this as HourKeepr support, so you can’t approve your own access.</div>}
      {rows.length === 0 ? <div className="note">No requests yet.</div> : (
        <div className="list">
          {[...open, ...rows.filter((r) => !open.includes(r)).slice(0, 8)].map((r) => (
            <div className="li" key={r.id}>
              <span style={{ flex: '1 1 240px' }}>
                <b style={{ fontWeight: 500 }}>{r.staff_name}</b> · {r.scope === 'full' ? 'Full access' : 'Read-only'} · {human(r.duration_min)}{r.break_glass ? ' · emergency' : ''}
                <span className="note" style={{ display: 'block' }}>{r.reason} · asked {when(r.requested_at)}{r.decided_by_name ? ` · ${r.state === 'denied' ? 'denied' : 'approved'} by ${r.decided_by_name}` : ''}{r.opened_count ? ` · opened ${r.opened_count}×` : ''}</span>
              </span>
              <span className={`pill ${r.state === 'approved' ? 'g' : r.state === 'pending' ? 'vv' : r.state === 'denied' ? 'r' : 'n'}`}>
                {r.state === 'approved' ? `Active until ${when(r.expires_at)}` : r.state === 'pending' ? 'Waiting for you' : r.state[0].toUpperCase() + r.state.slice(1)}
              </span>
              {!asSupport && r.state === 'pending' && <><button type="button" className="btn sm p" onClick={() => approve(r)}>Approve</button><button type="button" className="btn sm" onClick={() => void act(r, 'deny')}>Deny</button></>}
              {!asSupport && r.state === 'approved' && <button type="button" className="btn sm d" onClick={() => void act(r, 'end')}>End now</button>}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
