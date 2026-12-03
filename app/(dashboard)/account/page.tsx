'use client';

// Your account: two-step sign-in (authenticator app) on /api/auth/mfa.

import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore } from '@/store/auth';
import { useUI } from '@/components/ui';
import { TwoStepSetup } from '@/components/TwoStepSetup';

type State = { enabled: boolean; required: boolean; migrated: boolean; recoveryLeft: number };

export default function AccountPage() {
  const { token, user } = useAuthStore();
  const { modal, toast } = useUI();
  const [state, setState] = useState<State | null>(null);
  const [setup, setSetup] = useState(false);

  const load = useCallback(async () => {
    if (!token) return;
    try { setState(await apiFetch<State>('/api/auth/mfa', { token, expect: 'json' })); }
    catch (e: any) { toast(e?.message || 'Couldn’t load two-step status', 'warn'); }
  }, [token, toast]);
  useEffect(() => { void load(); }, [load]);

  const turnOff = () => modal({
    title: 'Turn off two-step sign-in?',
    body: (
      <>
        <p className="sub" style={{ margin: 0 }}>Enter a current code from your authenticator app to confirm.</p>
        <div className="fld"><label htmlFor="off-c">6-digit code</label><input id="off-c" className="in mono" name="code" inputMode="numeric" autoComplete="one-time-code" /></div>
      </>
    ),
    ok: 'Turn off', danger: true,
    onOk: async (v) => {
      try { await apiFetch('/api/auth/mfa', { token: token || undefined, method: 'DELETE', body: JSON.stringify({ code: String(v.code || '').replace(/\s/g, '') }), expect: 'json' }); toast('Two-step sign-in is off'); await load(); }
      catch (e: any) { toast(e?.message || 'Couldn’t turn it off', 'warn'); return false; }
    },
  });

  return (
    <>
      <div className="ph"><div><div className="sub">{user?.email}</div><h1>Your account</h1></div></div>

      <section className="card pad" style={{ display: 'flex', flexDirection: 'column', gap: 14, maxWidth: 720 }}>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <div><h2>Two-step sign-in</h2><div className="sub">A code from an authenticator app at every sign-in, on top of your password.</div></div>
          {state && (state.enabled ? <span className="pill g">On</span> : state.required ? <span className="pill a">Required</span> : <span className="pill n">Off</span>)}
        </div>
        {!state ? <div className="empty">Loading…</div> : !state.migrated ? (
          <div className="sub">Two-step sign-in needs the database update in <span className="mono">migrations/20261203_roles_settings_security.sql</span>.</div>
        ) : state.enabled ? (
          <>
            <div className="sub">{state.recoveryLeft} recovery {state.recoveryLeft === 1 ? 'code' : 'codes'} left.{state.required ? ' Your workspace requires two-step sign-in, so it can’t be turned off.' : ''}</div>
            {!state.required && <button type="button" className="btn d" style={{ alignSelf: 'flex-start' }} onClick={turnOff}>Turn off</button>}
          </>
        ) : setup ? (
          <TwoStepSetup token={token || undefined} onDone={() => { setSetup(false); toast('Two-step sign-in is on'); void load(); }} />
        ) : (
          <button type="button" className="btn p" style={{ alignSelf: 'flex-start' }} onClick={() => setSetup(true)}>Set up two-step sign-in</button>
        )}
      </section>
    </>
  );
}
