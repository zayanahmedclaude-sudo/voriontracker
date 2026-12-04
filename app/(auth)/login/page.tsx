'use client';

// Log in (prototype pLogin): password, then the two-step code when the
// account has it (or setup when the workspace requires it), plus SSO.

import { apiFetch } from '@/lib/api-client';
import { Suspense, useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { useAuthStore } from '@/store/auth';
import { AuthShell, AuthError, PasswordField } from '@/components/AuthShell';
import { TwoStepSetup } from '@/components/TwoStepSetup';
import { Icon } from '@/components/ui';

const WEB_LAST_ACTIVITY_KEY = 'worktrack-last-activity-at';
type Step = { kind: 'password' } | { kind: 'verify' | 'setup'; mfaToken: string; email: string };
type Sso = { enabled: boolean; label: string; required: boolean };

const toAuthUser = (u: any) => ({ id: u.id, name: u.name || u.full_name, email: u.email, role: u.role, teamId: u.teamId ?? u.department_id ?? null });

function LoginForm() {
  const params = useSearchParams();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [useRecovery, setUseRecovery] = useState(false);
  const [error, setError] = useState(params.get('sso_error') || '');
  const [loading, setLoading] = useState(false);
  const [show, setShow] = useState(false);
  const [step, setStep] = useState<Step>({ kind: 'password' });
  const [sso, setSso] = useState<Sso | null>(null);
  const { setAuth, user, token, hasHydrated } = useAuthStore();
  const router = useRouter();

  useEffect(() => { if (hasHydrated && user && token) router.replace(user.role === 'employee' ? '/me' : '/home'); }, [hasHydrated, router, token, user]);
  useEffect(() => {
    apiFetch<Sso>('/api/auth/sso', { expect: 'json' }).then(setSso).catch(() => setSso(null));
  }, []);

  const finish = (session: { token: string; user: any }) => {
    window.localStorage.setItem(WEB_LAST_ACTIVITY_KEY, String(Date.now()));
    const authUser = toAuthUser(session.user);
    setAuth(session.token, authUser);
    router.replace(authUser.role === 'employee' ? '/me' : '/home');
  };

  async function handleLogin(event: React.FormEvent) {
    event.preventDefault();
    if (!/@/.test(email) || !password) { setError('Enter your work email and password.'); return; }
    setLoading(true); setError('');
    try {
      const response = await apiFetch<Response>('/api/auth', { method: 'POST', body: JSON.stringify({ email, password, context: 'web' }) });
      const data = await response.json();
      if (!response.ok) { setError(data.error || 'That email and password don’t match. Check them and try again.'); return; }
      if (data.mfa) { setStep({ kind: data.mfa === 'setup' ? 'setup' : 'verify', mfaToken: data.mfaToken, email: data.email || email }); setPassword(''); return; }
      finish(data);
    } catch {
      setError('Network error. Please try again.');
    } finally { setLoading(false); }
  }

  async function handleVerify(event: React.FormEvent) {
    event.preventDefault();
    if (step.kind !== 'verify') return;
    setLoading(true); setError('');
    try {
      const body = useRecovery ? { action: 'verify', recoveryCode: code.trim(), mfaToken: step.mfaToken } : { action: 'verify', code: code.replace(/\s/g, ''), mfaToken: step.mfaToken };
      const data = await apiFetch<{ token: string; user: any }>('/api/auth/mfa', { method: 'POST', body: JSON.stringify(body), expect: 'json' });
      finish(data);
    } catch (e: any) {
      setError(e?.message || 'That code didn’t work.');
      if (e?.status === 401) { setStep({ kind: 'password' }); setCode(''); }
    } finally { setLoading(false); }
  }

  const ssoHref = `/api/auth/sso?start=1${email ? `&email=${encodeURIComponent(email)}` : ''}`;
  const back = () => { setStep({ kind: 'password' }); setCode(''); setError(''); };

  if (step.kind === 'setup') {
    return (
      <AuthShell>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div>
            <h1 style={{ fontSize: 26, margin: 0 }}>Set up two-step sign-in</h1>
            <p className="sub" style={{ margin: '8px 0 0' }}>Your workspace requires a code from an authenticator app for {step.email}.</p>
          </div>
          <TwoStepSetup mfaToken={step.mfaToken} onDone={({ session }) => { if (session) finish(session); else back(); }} />
          <button type="button" className="btn gh sm" style={{ alignSelf: 'flex-start', color: 'var(--ink2)' }} onClick={back}>← Back to log in</button>
        </div>
      </AuthShell>
    );
  }

  if (step.kind === 'verify') {
    return (
      <AuthShell>
        <form onSubmit={handleVerify} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div>
            <h1 style={{ fontSize: 28, margin: 0 }}>Enter your code</h1>
            <p className="sub" style={{ margin: '8px 0 0' }}>{useRecovery ? 'Use one of the recovery codes you saved.' : `Open your authenticator app for ${step.email}.`}</p>
          </div>
          {error && <AuthError>{error}</AuthError>}
          <div className="fld">
            <label htmlFor="lg-c">{useRecovery ? 'Recovery code' : '6-digit code'}</label>
            <input id="lg-c" className="in mono" style={{ height: 46, fontSize: 18, letterSpacing: useRecovery ? 0 : '.2em' }} autoFocus autoComplete="one-time-code"
              inputMode={useRecovery ? 'text' : 'numeric'} value={code} onChange={(e) => setCode(e.target.value)} placeholder={useRecovery ? 'xxxx-xxxx' : '123 456'} />
          </div>
          <button type="submit" className="btn p" style={{ height: 46 }} disabled={loading || !code.trim()}>{loading ? 'Checking…' : 'Continue'}</button>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <button type="button" className="btn gh sm" style={{ color: 'var(--ink2)' }} onClick={back}>← Back</button>
            <button type="button" className="btn gh sm" style={{ color: 'var(--lime)' }} onClick={() => { setUseRecovery((v) => !v); setCode(''); setError(''); }}>
              {useRecovery ? 'Use the app code' : 'Use a recovery code'}
            </button>
          </div>
        </form>
      </AuthShell>
    );
  }

  return (
    <AuthShell>
      <form onSubmit={handleLogin} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <div>
          <h1 style={{ fontSize: 30, margin: 0 }}>Log in to HourKeepr</h1>
          <p className="sub" style={{ margin: '8px 0 0' }}>For admins, managers, QA, clients and employees.</p>
        </div>
        {error && <AuthError>{error}</AuthError>}
        <div className="fld">
          <label htmlFor="lg-e">Work email</label>
          <input id="lg-e" className="in" style={{ height: 46, fontSize: 15 }} type="email" value={email} onChange={(e) => setEmail(e.target.value)}
            placeholder="you@company.com" autoComplete="username" autoFocus required />
        </div>
        {!sso?.required && (
          <>
            <div className="fld">
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <label htmlFor="lg-p">Password</label>
                <Link href={email ? `/forgot-password?email=${encodeURIComponent(email)}` : '/forgot-password'} style={{ fontSize: 12.5 }}>Forgot password?</Link>
              </div>
              <PasswordField id="lg-p" value={password} onChange={setPassword} placeholder="Your password" show={show} onToggle={() => setShow((v) => !v)} />
            </div>
            <button type="submit" className="btn p" style={{ height: 46, fontSize: 14.5 }} disabled={loading}>{loading ? 'Logging in…' : 'Log in'}</button>
          </>
        )}
        {sso?.enabled && (
          <>
            {!sso.required && <div className="row note" style={{ flexWrap: 'nowrap', gap: 10 }}><span style={{ flex: 1, height: 1, background: 'var(--line)' }} />or<span style={{ flex: 1, height: 1, background: 'var(--line)' }} /></div>}
            <a className={`btn ${sso.required ? 'p' : ''}`} style={{ height: 44, ...(sso.required ? { color: '#0C0F14' } : {}) }} href={ssoHref}>
              <Icon name="key" size={15} />Log in with {sso.label}
            </a>
            {sso.required && <span className="note">Your company signs in with single sign-on. Super Admins can still <button type="button" className="btn gh sm" style={{ height: 'auto', padding: 0, color: 'var(--lime)' }} onClick={() => setSso({ ...sso, required: false })}>use a password</button>.</span>}
          </>
        )}
        <span className="note" style={{ textAlign: 'center' }}>New to HourKeepr? <Link href="/signup" style={{ color: 'var(--lime)' }}>Start a free trial</Link></span>
      </form>
    </AuthShell>
  );
}

export default function LoginPage() {
  return <Suspense fallback={null}><LoginForm /></Suspense>;
}
