'use client';

// HourKeepr staff sign-in (prototype pPlatLogin). Password, then a two-step
// code; on the first sign-in, authenticator setup instead of the code.

import { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import QRCode from 'qrcode';
import { useRouter, useSearchParams } from 'next/navigation';
import { Icon } from '@/components/ui';
import { PasswordField } from '@/components/AuthShell';
import { PlatformAuthShell, PlatError, PLAT_RED } from '@/components/platform/PlatformAuthShell';
import { pfetch, platformApiUrl } from '@/lib/platform/client';

type Step = { kind: 'password' } | { kind: 'verify' | 'setup'; mfaToken: string };
const redBtn = { height: 46, background: PLAT_RED, borderColor: PLAT_RED, color: '#0C0F14', fontWeight: 600 } as const;

function safeNext(v: string | null) {
  return v && v.startsWith('/platform') && !v.startsWith('/platform/login') && !v.startsWith('//') ? v : '/platform';
}

function Setup({ mfaToken, onSignedIn, onError, onBack }: { mfaToken: string; onSignedIn: () => void; onError: (m: string, restart?: boolean) => void; onBack: () => void }) {
  const [secret, setSecret] = useState('');
  const [qr, setQr] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [codes, setCodes] = useState<string[] | null>(null);
  useEffect(() => {
    pfetch<{ secret: string; uri: string }>('/api/platform/auth/mfa', { method: 'POST', json: { action: 'setup', mfaToken } })
      .then(async (d) => { setSecret(d.secret); setQr(await QRCode.toDataURL(d.uri, { margin: 1, width: 200 })); })
      .catch((e) => onError(e.message, e.status === 401));
    // A new secret is made per call, so run this once per sign-in attempt only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mfaToken]);

  if (codes) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="row" style={{ gap: 8, color: 'var(--green)' }}><Icon name="check" size={16} />Two-step sign-in is on</div>
        <p className="sub" style={{ margin: 0 }}>Save these recovery codes somewhere safe. Each works once if you lose your phone. You won’t see them again.</p>
        <pre className="mono" style={{ margin: 0, padding: '12px 14px', background: 'var(--bg)', border: '1px solid var(--line)', borderRadius: 10, fontSize: 13, lineHeight: 1.8, columns: 2 }}>{codes.join('\n')}</pre>
        <div className="row">
          <button type="button" className="btn" onClick={() => void navigator.clipboard.writeText(codes.join('\n'))}><Icon name="copy" size={14} />Copy codes</button>
          <button type="button" className="btn" style={redBtn} onClick={onSignedIn}>I’ve saved them</button>
        </div>
      </div>
    );
  }
  const enable = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const d = await pfetch<{ recoveryCodes: string[] }>('/api/platform/auth/mfa', { method: 'POST', json: { action: 'enable', mfaToken, code: code.replace(/\s/g, '') } });
      setCodes(d.recoveryCodes);
    } catch (err: any) { onError(err.message, err.status === 401); } finally { setBusy(false); }
  };
  return (
    <form onSubmit={enable} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <p className="sub" style={{ margin: 0 }}>Staff accounts always use two-step sign-in. Scan this with an authenticator app, then enter the 6-digit code.</p>
      <div className="row" style={{ gap: 16, flexWrap: 'wrap', alignItems: 'flex-start' }}>
        <div style={{ width: 200, height: 200, borderRadius: 12, background: '#fff', display: 'grid', placeItems: 'center', flex: 'none' }}>
          {qr ? <img src={qr} alt="QR code for your authenticator app" width={200} height={200} style={{ borderRadius: 12 }} /> : <span className="spin" aria-hidden="true" />}
        </div>
        <div style={{ flex: '1 1 160px', display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span className="note">Can’t scan? Enter this key instead:</span>
          <code className="mono" style={{ fontSize: 13, wordBreak: 'break-all', color: 'var(--lime)' }}>{secret || '…'}</code>
        </div>
      </div>
      <div className="fld">
        <label htmlFor="pl-sc">6-digit code</label>
        <input id="pl-sc" className="in mono" style={{ height: 46, fontSize: 18, letterSpacing: '.2em', maxWidth: 220 }} inputMode="numeric" autoComplete="one-time-code"
          value={code} onChange={(e) => setCode(e.target.value.replace(/[^0-9 ]/g, '').slice(0, 7))} placeholder="123 456" />
      </div>
      <button type="submit" className="btn" style={redBtn} disabled={busy || code.replace(/\s/g, '').length !== 6}>{busy ? 'Checking…' : 'Turn on and sign in'}</button>
      <button type="button" className="btn gh sm" style={{ alignSelf: 'flex-start', color: 'var(--ink2)' }} onClick={onBack}>← Back</button>
    </form>
  );
}

function LoginForm() {
  const params = useSearchParams();
  const router = useRouter();
  const next = safeNext(params.get('next'));
  const [step, setStep] = useState<Step>({ kind: 'password' });
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [show, setShow] = useState(false);
  const [code, setCode] = useState('');
  const [recovery, setRecovery] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    // Already signed in? Go straight to the console.
    fetch(platformApiUrl('/api/platform/me'), { credentials: 'include', cache: 'no-store' }).then((r) => { if (r.ok) router.replace(next); }).catch(() => {});
  }, [next, router]);

  const back = () => { setStep({ kind: 'password' }); setCode(''); setError(''); };
  const onSetupError = (m: string, restart?: boolean) => { setError(m); if (restart) back(); };

  async function signIn(e: React.FormEvent) {
    e.preventDefault();
    if (!/@/.test(email) || !password) { setError('Enter your staff email and password.'); return; }
    setBusy(true); setError('');
    try {
      const d = await pfetch<{ mfa: 'verify' | 'setup'; mfaToken: string }>('/api/platform/auth', { method: 'POST', json: { email, password } });
      setPassword('');
      setStep({ kind: d.mfa, mfaToken: d.mfaToken });
    } catch (err: any) { setError(err.message); } finally { setBusy(false); }
  }

  async function verify(e: React.FormEvent) {
    e.preventDefault();
    if (step.kind !== 'verify') return;
    setBusy(true); setError('');
    try {
      await pfetch('/api/platform/auth/mfa', { method: 'POST', json: recovery
        ? { action: 'verify', mfaToken: step.mfaToken, recoveryCode: code.trim() }
        : { action: 'verify', mfaToken: step.mfaToken, code: code.replace(/\s/g, '') } });
      router.replace(next);
    } catch (err: any) {
      setError(err.message);
      if (err.status === 401) back();
    } finally { setBusy(false); }
  }

  if (step.kind === 'setup') {
    return (
      <PlatformAuthShell>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div><h1 style={{ fontSize: 26, margin: 0 }}>Set up two-step sign-in</h1></div>
          {error && <PlatError>{error}</PlatError>}
          <Setup mfaToken={step.mfaToken} onSignedIn={() => router.replace(next)} onError={onSetupError} onBack={back} />
        </div>
      </PlatformAuthShell>
    );
  }

  if (step.kind === 'verify') {
    return (
      <PlatformAuthShell>
        <form onSubmit={verify} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div>
            <h1 style={{ fontSize: 26, margin: 0 }}>Two-step verification</h1>
            <p className="sub" style={{ margin: '8px 0 0' }}>{recovery ? 'Use one of the recovery codes you saved.' : 'Enter the 6-digit code from your authenticator app.'}</p>
          </div>
          {error && <PlatError>{error}</PlatError>}
          <div className="fld">
            <label htmlFor="pl-c">{recovery ? 'Recovery code' : 'Code'}</label>
            <input id="pl-c" className="in mono" autoFocus autoComplete="one-time-code" inputMode={recovery ? 'text' : 'numeric'}
              style={{ height: 50, fontSize: 22, letterSpacing: recovery ? 0 : '.3em', textAlign: 'center' }}
              value={code} onChange={(e) => setCode(e.target.value)} placeholder={recovery ? 'xxxxx-xxxxx' : '123456'} />
          </div>
          <button type="submit" className="btn" style={redBtn} disabled={busy || !code.trim()}>{busy ? 'Checking…' : 'Verify and sign in'}</button>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <button type="button" className="btn gh sm" style={{ color: 'var(--ink2)' }} onClick={back}>← Back</button>
            <button type="button" className="btn gh sm" style={{ color: 'var(--lime)' }} onClick={() => { setRecovery((v) => !v); setCode(''); setError(''); }}>
              {recovery ? 'Use the app code' : 'Use a recovery code'}
            </button>
          </div>
        </form>
      </PlatformAuthShell>
    );
  }

  return (
    <PlatformAuthShell>
      <form onSubmit={signIn} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <div>
          <span className="pill r" style={{ marginBottom: 12 }}><Icon name="lock" size={11} />Restricted</span>
          <h1 style={{ fontSize: 28, margin: '8px 0 0' }}>HourKeepr staff sign-in</h1>
          <p className="sub" style={{ margin: '8px 0 0' }}>For the HourKeepr team only. Customers log in on the <Link href="/login" style={{ color: 'var(--lime)' }}>main login page</Link>.</p>
        </div>
        {error && <PlatError>{error}</PlatError>}
        <div className="fld">
          <label htmlFor="pl-e">Staff email</label>
          <input id="pl-e" className="in" style={{ height: 46, fontSize: 15 }} type="email" autoComplete="username" autoFocus required
            value={email} onChange={(e) => setEmail(e.target.value)} />
        </div>
        <div className="fld">
          <label htmlFor="pl-p">Password</label>
          <PasswordField id="pl-p" value={password} onChange={setPassword} show={show} onToggle={() => setShow((v) => !v)} />
        </div>
        <button type="submit" className="btn" style={redBtn} disabled={busy}>{busy ? 'Checking…' : 'Continue'}</button>
      </form>
    </PlatformAuthShell>
  );
}

export default function PlatformLoginPage() {
  return <Suspense fallback={null}><LoginForm /></Suspense>;
}
