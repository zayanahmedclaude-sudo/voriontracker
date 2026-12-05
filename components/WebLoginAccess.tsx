'use client';

// Settings → Security → Web dashboard access. Super Admins choose which roles
// may sign in to the web dashboard, and let specific people in despite their
// role. The desktop agent is not affected. Enforced in /api/auth, SSO, the
// two-step step and /api/access/me (lib/settings isWebLoginBlocked).

import { useEffect, useMemo, useState } from 'react';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore } from '@/store/auth';
import { Icon, Switch } from '@/components/ui';
import { normalizeRole, roleLabel, type Role } from '@/lib/roles';

export type WebLogin = { blockedRoles: string[]; allowUsers: string[] };
type Person = { id: string; full_name?: string; name?: string; email?: string; role?: string; account_status?: string | null };

const ROLES: Role[] = ['admin', 'hr', 'executive', 'qa_manager', 'qa_lead', 'qa', 'client', 'employee'];

export default function WebLoginAccess({ value, disabled, onSave }: {
  value: WebLogin; disabled: boolean; onSave: (next: WebLogin, msg: string) => Promise<boolean>;
}) {
  const { token } = useAuthStore();
  const [people, setPeople] = useState<Person[]>([]);
  const [q, setQ] = useState('');

  useEffect(() => {
    if (!token) return;
    apiFetch<Person[]>('/api/users', { token, expect: 'json' })
      .then((d) => setPeople(Array.isArray(d) ? d : []))
      .catch(() => setPeople([]));
  }, [token]);

  const byId = useMemo(() => new Map(people.map((p) => [String(p.id), p])), [people]);
  const countByRole = useMemo(() => {
    const m = new Map<string, number>();
    for (const p of people) {
      if (p.account_status === 'left' || p.account_status === 'terminated') continue;
      const r = normalizeRole(p.role);
      m.set(r, (m.get(r) || 0) + 1);
    }
    return m;
  }, [people]);

  const blocked = new Set(value.blockedRoles);
  const allowed = value.allowUsers;
  const name = (p?: Person) => p?.full_name || p?.name || p?.email || 'Unknown person';

  const setRole = (role: Role, canSignIn: boolean) => {
    const next = canSignIn ? value.blockedRoles.filter((r) => r !== role) : [...value.blockedRoles, role];
    void onSave({ ...value, blockedRoles: next }, `${roleLabel(role)} ${canSignIn ? 'can sign in to the web dashboard' : 'can no longer sign in to the web dashboard'}`);
  };
  const allow = (p: Person) => {
    setQ('');
    void onSave({ ...value, allowUsers: [...allowed, String(p.id)] }, `${name(p)} can sign in to the web dashboard`);
  };
  const remove = (id: string) => void onSave({ ...value, allowUsers: allowed.filter((x) => x !== id) }, `${name(byId.get(id))} removed from the allowed list`);

  const needle = q.trim().toLowerCase();
  const matches = needle
    ? people.filter((p) => normalizeRole(p.role) !== 'superadmin' && !allowed.includes(String(p.id))
      && `${name(p)} ${p.email || ''}`.toLowerCase().includes(needle)).slice(0, 6)
    : [];

  return (
    <section className="card pad" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <div>
        <h2>Web dashboard access</h2>
        <div className="sub">Choose who can sign in to the web dashboard. The desktop app keeps working for everyone. People already signed in are signed out within a minute.</div>
      </div>

      <div className="row" style={{ flexWrap: 'nowrap', padding: '12px 0', borderTop: '1px solid var(--line)', marginTop: 8 }}>
        <div style={{ flex: 1 }}><div style={{ fontWeight: 500 }}>Super Admin</div><div className="note">Always allowed, so nobody is locked out</div></div>
        <Switch on onChange={() => undefined} label="Super Admin web sign-in" disabled />
      </div>
      {ROLES.map((role) => {
        const n = countByRole.get(role) || 0;
        return (
          <div key={role} className="row" style={{ flexWrap: 'nowrap', padding: '12px 0', borderTop: '1px solid var(--line)' }}>
            <div style={{ flex: 1 }}>
              <div style={{ fontWeight: 500 }}>{roleLabel(role)}</div>
              <div className="note">{n} {n === 1 ? 'person' : 'people'} · {blocked.has(role) ? 'Web sign-in off' : 'Can sign in on the web'}</div>
            </div>
            <Switch on={!blocked.has(role)} onChange={(v) => setRole(role, v)} label={`${roleLabel(role)} web sign-in`} disabled={disabled} />
          </div>
        );
      })}

      <div style={{ padding: '14px 0 4px', borderTop: '1px solid var(--line)', display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div>
          <div style={{ fontWeight: 500 }}>Always allowed</div>
          <div className="note">These people can sign in on the web even when their role is turned off.</div>
        </div>
        {allowed.length > 0 && (
          <div className="row" style={{ gap: 6 }}>
            {allowed.map((id) => {
              const p = byId.get(id);
              return (
                <span key={id} className="chip on" style={{ gap: 6 }}>
                  {name(p)}{p?.role ? <span className="note" style={{ margin: 0 }}>{roleLabel(normalizeRole(p.role))}</span> : null}
                  {!disabled && (
                    <button type="button" aria-label={`Remove ${name(p)}`} onClick={() => remove(id)}
                      style={{ background: 'none', border: 0, padding: 0, cursor: 'pointer', color: 'var(--mute)', display: 'inline-flex' }}>
                      <Icon name="x" size={13} />
                    </button>
                  )}
                </span>
              );
            })}
          </div>
        )}
        <div style={{ position: 'relative', maxWidth: 360 }}>
          <label className="sr" htmlFor="wl-search">Add a person</label>
          <input id="wl-search" className="in" placeholder="Add a person by name or email" value={q} disabled={disabled}
            onChange={(e) => setQ(e.target.value)} autoComplete="off" />
          {matches.length > 0 && (
            <div className="card" style={{ position: 'absolute', zIndex: 20, top: 'calc(100% + 4px)', left: 0, right: 0, padding: 4, boxShadow: 'var(--shadow, 0 8px 24px rgba(0,0,0,.18))' }}>
              {matches.map((p) => (
                <button key={p.id} type="button" onClick={() => allow(p)}
                  style={{ display: 'flex', width: '100%', justifyContent: 'space-between', gap: 10, padding: '8px 10px', background: 'none', border: 0, borderRadius: 8, cursor: 'pointer', color: 'var(--ink)', textAlign: 'left' }}
                  onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--bg)'; }}
                  onMouseLeave={(e) => { e.currentTarget.style.background = 'none'; }}>
                  <span>{name(p)}<span className="note" style={{ display: 'block', margin: 0 }}>{p.email}</span></span>
                  <span className="note" style={{ margin: 0 }}>{roleLabel(normalizeRole(p.role))}</span>
                </button>
              ))}
            </div>
          )}
          {needle && matches.length === 0 && <div className="note" style={{ marginTop: 6 }}>No one matches “{q.trim()}”.</div>}
        </div>
      </div>
    </section>
  );
}
