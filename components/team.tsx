'use client';

// Team dialogs shared by the prototype pages: person card and message
// (prototype A.person, msgModal, A.nudge).

import { useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { useAuthStore, canSendAlerts } from '@/store/auth';
import { Icon, Pill, initials, hm, useUI, type Tone } from '@/components/ui';
import { STATUS_LABEL, sendMessage, type Status, type TeamRow } from '@/lib/useTeam';
import type { Role } from '@/lib/roles';

export const statusTone = (s: Status): Tone => (s === 'working' ? 'g' : s === 'idle' || s === 'on_break' ? 'a' : 'n');

export const firstName = (n: string) => String(n).split(' ')[0];

export function StatusPill({ status }: { status: Status }) {
  return <Pill tone={statusTone(status)}>{STATUS_LABEL[status]}</Pill>;
}

export function useTeamDialogs() {
  const { token, user } = useAuthStore();
  const router = useRouter();
  const { modal, closeModal, toast } = useUI();
  const canMessage = !!user && canSendAlerts(user.role as Role);
  const me = user?.name ? firstName(user.name) : '';

  const message = useCallback((p: { id: string; name: string }, text?: string, title?: string) => {
    if (!canMessage || !token) { toast('Your role can’t send messages to employees.', 'warn'); return; }
    modal({
      title: title || `Message ${p.name}`,
      body: (
        <>
          <div className="fld"><label htmlFor="m-to">To</label><input id="m-to" className="in" value={p.name} readOnly /></div>
          <div className="fld">
            <label htmlFor="m-body">Message</label>
            <textarea id="m-body" className="in" name="body" rows={4} defaultValue={text ?? `Hi ${firstName(p.name)}, quick note from ${me}: `} />
          </div>
          <div className="note">Sent as an in-app notification on their computer.</div>
        </>
      ),
      ok: 'Send',
      onOk: async (v) => {
        const body = String(v.body || '');
        if (!body) { toast('Write a message first', 'warn'); return false; }
        try {
          await sendMessage(token, p.id, `Message from ${me || 'your manager'}`, body);
          toast(`Message sent to ${p.name}`);
        } catch (e: any) {
          toast(e?.message || 'Message not sent', 'warn');
          return false;
        }
      },
    });
  }, [canMessage, token, modal, toast, me]);

  const nudge = useCallback((p: { id: string; name: string }) => message(
    p,
    `Hi ${firstName(p.name)}, just checking in. Everything OK? If you need a short break, take one. Thanks!`,
    `Check in with ${p.name}`,
  ), [message]);

  const person = useCallback((p: TeamRow) => {
    modal({
      title: p.name,
      body: (
        <>
          <div className="who">
            <span className="av" style={{ width: 44, height: 44 }}>{initials(p.name)}</span>
            <span><b>{p.name}</b><small>{[p.department, p.email].filter(Boolean).join(' · ')}</small></span>
          </div>
          <div className="kpis">
            <div className="kpi"><div className="l">Status</div><div style={{ marginTop: 8 }}><StatusPill status={p.current_status} /></div></div>
            <div className="kpi"><div className="l">Today</div><div className="v" style={{ fontSize: 20 }}>{hm(p.total_seconds / 60)}</div></div>
            <div className="kpi"><div className="l">Activity</div><div className="v" style={{ fontSize: 20 }}>{p.avg_activity_pct == null ? '—' : `${Math.round(p.avg_activity_pct)}%`}</div></div>
          </div>
          <div className="sub">Now: {p.current_app || (p.current_status === 'offline' ? 'Offline' : 'No app reported')}</div>
        </>
      ),
      foot: (
        <>
          {canMessage && <button type="button" className="btn" onClick={() => message(p)}><Icon name="msg" size={14} />Message</button>}
          <button type="button" className="btn" onClick={() => { closeModal(); router.push(`/timeline?employee=${encodeURIComponent(p.id)}`); }}>View timeline</button>
          <button type="button" className="btn p" onClick={closeModal}>Close</button>
        </>
      ),
    });
  }, [modal, closeModal, message, router, canMessage]);

  return { message, nudge, person, canMessage };
}
