'use client';

// Staff & access (prototype pStaff): the platform team, their roles, and what
// each role can do. Every change is written to the platform audit.

import { useCallback, useEffect, useState } from 'react';
import { Card, Check, Empty, PageHead, Pill, Who, useUI, Icon } from '@/components/ui';
import { useStaff } from '@/components/platform/StaffContext';
import { fmtWhen, pfetch } from '@/lib/platform/client';

type Row = {
  id: string; email: string; name: string; role_key: string; status: 'invited' | 'active' | 'disabled';
  totp_enabled: boolean; last_sign_in_at: string | null; invite_expired: boolean; open_sessions: number;
};
type Role = { key: string; name: string; permissions: string[]; is_locked: boolean };
type Data = { me: string; staff: Row[]; roles: Role[]; permissions: Array<{ key: string; label: string }> };

export default function StaffPage() {
  const me = useStaff();
  const { modal, toast, closeModal } = useUI();
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(() => {
    pfetch<Data>('/api/platform/staff').then(setData).catch((e) => setError(e.message));
  }, []);
  useEffect(load, [load]);

  const showLink = (title: string, r: { inviteUrl: string; emailed: boolean }) => modal({
    title,
    body: (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <p className="sub" style={{ margin: 0 }}>{r.emailed ? 'We emailed them this link. You can also send it yourself.' : 'Email isn’t set up, so send them this link yourself.'} It works once and expires in 7 days.</p>
        <textarea className="in mono" rows={3} readOnly value={r.inviteUrl} onFocus={(e) => e.currentTarget.select()} />
      </div>
    ),
    foot: (
      <>
        <button type="button" className="btn" onClick={() => { void navigator.clipboard.writeText(r.inviteUrl); toast('Link copied'); }}><Icon name="copy" size={14} />Copy link</button>
        <button type="button" className="btn p" onClick={closeModal}>Done</button>
      </>
    ),
  });

  const act = async (row: Row, body: Record<string, unknown>, done: string) => {
    try {
      const r = await pfetch<{ inviteUrl?: string; emailed?: boolean; self?: boolean }>(`/api/platform/staff/${row.id}`, { method: 'PATCH', json: body });
      if (r.self) { window.location.replace('/platform/login'); return; }
      if (r.inviteUrl) showLink(`New invite for ${row.name}`, { inviteUrl: r.inviteUrl, emailed: !!r.emailed }); else toast(done);
      load();
    } catch (e: any) { toast(e.message, 'warn'); load(); }
  };

  const invite = () => {
    if (!data) return;
    const roles = data.roles.filter((r) => r.key !== 'owner' || me.roleKey === 'owner');
    modal({
      title: 'Invite platform staff',
      body: (
        <>
          <div className="fld"><label htmlFor="is-n">Name</label><input id="is-n" className="in" name="name" autoFocus /></div>
          <div className="fld"><label htmlFor="is-e">Email</label><input id="is-e" className="in" name="email" type="email" /></div>
          <div className="fld"><label htmlFor="is-r">Role</label>
            <select id="is-r" className="in" name="role" defaultValue={roles.find((r) => r.key === 'support')?.key || roles[0]?.key}>
              {roles.map((r) => <option key={r.key} value={r.key}>{r.name}</option>)}
            </select>
          </div>
          <div className="note">They choose a password from the invite link, then set up two-step sign-in.</div>
        </>
      ),
      ok: 'Send invite',
      onOk: async (v) => {
        const name = String(v.name || '').trim(), email = String(v.email || '').trim();
        if (!name || !/@/.test(email)) { toast('Add a name and email', 'warn'); return false; }
        try {
          const r = await pfetch<{ inviteUrl: string; emailed: boolean }>('/api/platform/staff', { method: 'POST', json: { name, email, role: v.role } });
          load();
          setTimeout(() => showLink(`${name} is invited`, r), 0);
        } catch (e: any) { toast(e.message, 'warn'); return false; }
      },
    });
  };

  const remove = (row: Row) => modal({
    title: `Remove ${row.name}?`,
    body: <p className="sub" style={{ margin: 0 }}>They lose access to the platform console right away and every session they have open ends.</p>,
    ok: 'Remove', danger: true,
    onOk: () => { void act(row, { action: 'disable' }, `Removed ${row.name}`); },
  });

  const togglePerm = async (role: Role, perm: string) => {
    if (!data) return;
    const next = role.permissions.includes(perm) ? role.permissions.filter((p) => p !== perm) : [...role.permissions, perm];
    setData({ ...data, roles: data.roles.map((r) => (r.key === role.key ? { ...r, permissions: next } : r)) });
    try { await pfetch('/api/platform/staff/roles', { method: 'PATCH', json: { key: role.key, permissions: next } }); }
    catch (e: any) { toast(e.message, 'warn'); load(); }
  };

  if (error) return <Card pad><span role="alert">{error}</span></Card>;
  if (!data) return <Empty>Loading staff…</Empty>;
  const roleName = (k: string) => data.roles.find((r) => r.key === k)?.name || k;
  const activeOwners = data.staff.filter((s) => s.role_key === 'owner' && s.status === 'active').length;

  return (
    <>
      <PageHead sub="Your own team, separate from tenant roles" title="Staff & access"
        right={<button type="button" className="btn p" onClick={invite}><Icon name="plus" size={14} color="#0C0F14" />Invite staff</button>} />

      <Card title="Platform staff" right={<span className="note">{data.staff.filter((s) => s.status !== 'disabled').length} people</span>}>
        <div className="scroll">
          <table className="stack">
            <thead><tr><th>Name</th><th>Role</th><th>Status</th><th>Last sign-in</th><th><span className="sr">Actions</span></th></tr></thead>
            <tbody>
              {data.staff.map((s) => {
                const self = s.id === data.me;
                const ownerLocked = s.role_key === 'owner' && (me.roleKey !== 'owner' || (s.status === 'active' && activeOwners <= 1));
                return (
                  <tr key={s.id} style={s.status === 'disabled' ? { opacity: 0.55 } : undefined}>
                    <td><Who name={s.name} detail={s.email} /></td>
                    <td>
                      <label htmlFor={`sr-${s.id}`} className="sr">Role for {s.name}</label>
                      <select id={`sr-${s.id}`} className="in" style={{ height: 34 }} value={s.role_key}
                        disabled={self || ownerLocked || s.status === 'disabled'}
                        onChange={(e) => void act(s, { role: e.target.value }, `${s.name} is now ${roleName(e.target.value)}`)}>
                        {data.roles.filter((r) => r.key !== 'owner' || me.roleKey === 'owner' || s.role_key === 'owner').map((r) => <option key={r.key} value={r.key}>{r.name}</option>)}
                      </select>
                    </td>
                    <td>
                      <span className="row" style={{ gap: 6 }}>
                        {s.status === 'active' && <Pill tone="g">Active</Pill>}
                        {s.status === 'invited' && <Pill tone={s.invite_expired ? 'a' : 'b'}>{s.invite_expired ? 'Invite expired' : 'Invited'}</Pill>}
                        {s.status === 'disabled' && <Pill tone="n">Removed</Pill>}
                        {s.status === 'active' && !s.totp_enabled && <Pill tone="a">No two-step yet</Pill>}
                        {self && <Pill tone="l">You</Pill>}
                      </span>
                    </td>
                    <td className="sub">{fmtWhen(s.last_sign_in_at)}{s.open_sessions > 0 && <span className="note" style={{ display: 'block' }}>{s.open_sessions} open session{s.open_sessions === 1 ? '' : 's'}</span>}</td>
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      {s.status === 'invited' && <button type="button" className="btn sm" onClick={() => void act(s, { action: 'reinvite' }, 'Invite sent')}>Resend invite</button>}
                      {s.status === 'active' && s.open_sessions > 0 && <button type="button" className="btn sm" onClick={() => void act(s, { action: 'signout' }, `${s.name} was signed out everywhere`)}>{self ? 'Sign me out everywhere' : 'Sign out'}</button>}
                      {s.status !== 'disabled' && !self && !ownerLocked && <button type="button" className="btn sm d" onClick={() => remove(s)}>Remove</button>}
                      {s.status === 'disabled' && (me.roleKey === 'owner' || s.role_key !== 'owner') && <button type="button" className="btn sm" onClick={() => void act(s, { action: 'enable' }, `${s.name} has access again`)}>Restore</button>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Card>

      <Card style={{ overflow: 'hidden' }} title="What each staff role can do" right={<span className="note">Every support session is logged and shown to the tenant</span>}>
        <div className="scroll">
          <table>
            <thead><tr><th>Role</th>{data.permissions.map((p) => <th key={p.key} style={{ textAlign: 'center' }}>{p.label}</th>)}</tr></thead>
            <tbody>
              {data.roles.map((r) => (
                <tr key={r.key}>
                  <td style={{ fontWeight: 500 }}>{r.name}</td>
                  {data.permissions.map((p) => (
                    <td key={p.key} style={{ textAlign: 'center' }}>
                      {r.is_locked
                        ? <span style={{ opacity: 0.55, display: 'inline-block' }}><Check on label={`${r.name}: ${p.label}`} onChange={() => {}} /></span>
                        : <Check on={r.permissions.includes(p.key)} label={`${r.name}: ${p.label}`} onChange={() => void togglePerm(r, p.key)} />}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </>
  );
}
