'use client';

// "You don't have access" page (prototype pDenied) with Request access.

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore } from '@/store/auth';
import { moduleDef, type ModuleKey } from '@/lib/access-model';
import { roleLabel } from '@/lib/roles';
import { useAccess } from '@/lib/useAccess';
import { Icon, useUI } from '@/components/ui';
import { useTimeDisplay } from '@/lib/useTimeDisplay';

type MyRequest = { id: string; module: string; status: string; decision_note: string | null; created_at: string };

export function NoAccess({ module, home = '/home', label: pageLabel }: { module?: ModuleKey; home?: string; label?: string }) {
  const display = useTimeDisplay();
  const { token } = useAuthStore();
  const { access } = useAccess();
  const { modal, toast } = useUI();
  const [mine, setMine] = useState<MyRequest | null>(null);
  const label = pageLabel || (module && moduleDef(module)?.label) || 'this page';
  const role = access ? access.roleName || roleLabel(access.role) : '';

  useEffect(() => {
    if (!token || !module) return;
    apiFetch<MyRequest[]>('/api/access/requests', { token, expect: 'json' })
      .then((rows) => setMine((Array.isArray(rows) ? rows : []).find((r) => r.module === module) || null))
      .catch(() => {});
  }, [module, token]);

  const request = () => modal({
    title: `Request access to ${label}`,
    body: (
      <>
        <p className="sub" style={{ margin: 0 }}>Your Super Admin gets the request and can change your role in Roles &amp; access.</p>
        <div className="fld"><label htmlFor="ra-r">Why do you need it? (optional)</label>
          <textarea id="ra-r" className="in" name="reason" rows={3} placeholder="e.g. I review the night shift’s screenshots" style={{ height: 'auto', padding: 10 }} /></div>
      </>
    ),
    ok: 'Send request',
    onOk: async (v) => {
      try {
        const res = await apiFetch<{ id: string; alreadyPending: boolean }>('/api/access/requests', {
          token: token || undefined, method: 'POST', expect: 'json',
          body: JSON.stringify({ module, page: window.location.pathname, reason: String(v.reason || '') }),
        });
        toast(res.alreadyPending ? 'You already asked. Your request is still waiting.' : 'Access request sent to your Super Admin');
        setMine({ id: res.id, module: module || '', status: 'pending', decision_note: null, created_at: new Date().toISOString() });
      } catch (e: any) { toast(e?.message || 'Couldn’t send the request', 'warn'); return false; }
    },
  });

  return (
    <div className="card pad" style={{ maxWidth: 560, margin: '8vh auto 0', display: 'flex', flexDirection: 'column', gap: 14, alignItems: 'flex-start' }}>
      <span style={{ width: 44, height: 44, borderRadius: 12, background: 'var(--s3)', display: 'grid', placeItems: 'center' }}><Icon name="lock" size={20} color="var(--warning)" /></span>
      <h1 style={{ fontSize: 24, margin: 0 }}>You don’t have access to {label}</h1>
      <p className="sub" style={{ margin: 0 }}>
        {role ? <>Your role, <b style={{ color: 'var(--ink)' }}>{role}</b>, can’t open it.</> : 'Your role can’t open it.'} {module ? 'A Super Admin can change this in Roles & access.' : 'Only some built-in roles can open this page.'}
      </p>
      {mine?.status === 'pending' && <span className="pill a">Request sent {display.date(mine.created_at, display.zone, { short: true, weekday: false })} · waiting</span>}
      {mine?.status === 'denied' && <span className="pill r">Last request not approved{mine.decision_note ? `: ${mine.decision_note}` : ''}</span>}
      <div className="row">
        {module && mine?.status !== 'pending' && <button type="button" className="btn p" onClick={request}>Request access</button>}
        <Link className="btn" href={home}>Go to my start page</Link>
      </div>
    </div>
  );
}
