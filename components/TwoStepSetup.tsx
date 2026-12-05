'use client';

// Authenticator-app setup, used on /account and during sign-in when
// two-step is required but not set up yet. Talks to /api/auth/mfa.

import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { apiFetch } from '@/lib/api-client';
import { Icon } from '@/components/ui';

export type MfaSession = { token: string; user: any };

export function TwoStepSetup({ token, mfaToken, onDone }: {
  token?: string;
  mfaToken?: string;
  onDone: (result: { recoveryCodes: string[]; session?: MfaSession }) => void;
}) {
  const [secret, setSecret] = useState('');
  const [qr, setQr] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [session, setSession] = useState<MfaSession | undefined>();

  useEffect(() => {
    let live = true;
    apiFetch<{ secret: string; uri: string }>('/api/auth/mfa', { token, method: 'POST', body: JSON.stringify({ action: 'setup', mfaToken }), expect: 'json' })
      .then(async (d) => {
        if (!live) return;
        setSecret(d.secret);
        setQr(await QRCode.toDataURL(d.uri, { margin: 1, width: 200 }));
      })
      .catch((e) => live && setError(e?.message || 'Couldn’t start setup'));
    return () => { live = false; };
  }, [token, mfaToken]);

  const enable = async () => {
    setBusy(true); setError('');
    try {
      const d = await apiFetch<{ recoveryCodes: string[]; token?: string; user?: any }>('/api/auth/mfa', {
        token, method: 'POST', body: JSON.stringify({ action: 'enable', code: code.replace(/\s/g, ''), mfaToken }), expect: 'json',
      });
      setCodes(d.recoveryCodes);
      if (d.token && d.user) setSession({ token: d.token, user: d.user });
    } catch (e: any) { setError(e?.message || 'That code didn’t work'); }
    finally { setBusy(false); }
  };

  if (codes) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="row" style={{ gap: 8, color: 'var(--green)' }}><Icon name="check" size={16} />Two-step sign-in is on</div>
        <p className="sub" style={{ margin: 0 }}>Save these recovery codes somewhere safe. Each works once if you lose your phone. You won’t see them again.</p>
        <pre className="mono" style={{ margin: 0, padding: '12px 14px', background: 'var(--bg)', border: '1px solid var(--line)', borderRadius: 10, fontSize: 13, lineHeight: 1.8, columns: 2 }}>{codes.join('\n')}</pre>
        <div className="row">
          <button type="button" className="btn" onClick={() => void navigator.clipboard.writeText(codes.join('\n'))}><Icon name="copy" size={14} />Copy codes</button>
          <button type="button" className="btn p" onClick={() => onDone({ recoveryCodes: codes, session })}>I’ve saved them</button>
        </div>
      </div>
    );
  }

  return (
    <form style={{ display: 'flex', flexDirection: 'column', gap: 14 }} onSubmit={(e) => { e.preventDefault(); void enable(); }}>
      <p className="sub" style={{ margin: 0 }}>Scan this with Google Authenticator, Microsoft Authenticator, 1Password or any authenticator app, then enter the 6-digit code it shows.</p>
      <div className="row" style={{ gap: 16, flexWrap: 'wrap', alignItems: 'flex-start' }}>
        <div style={{ width: 200, height: 200, borderRadius: 12, background: '#fff', display: 'grid', placeItems: 'center', flex: 'none' }}>
          {qr ? <img src={qr} alt="QR code for your authenticator app" width={200} height={200} style={{ borderRadius: 12 }} /> : <span className="spin" aria-hidden="true" />}
        </div>
        <div style={{ flex: '1 1 200px', display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span className="note">Can’t scan? Enter this key instead:</span>
          <code className="mono" style={{ fontSize: 13, wordBreak: 'break-all', color: 'var(--lime)' }}>{secret || '…'}</code>
        </div>
      </div>
      <div className="fld">
        <label htmlFor="mfa-c">6-digit code</label>
        <input id="mfa-c" className="in mono" style={{ height: 46, fontSize: 18, letterSpacing: '.2em', maxWidth: 220 }} inputMode="numeric" autoComplete="one-time-code"
          value={code} onChange={(e) => setCode(e.target.value.replace(/[^0-9 ]/g, '').slice(0, 7))} placeholder="123 456" />
      </div>
      {error && <div style={{ color: 'var(--danger)', fontSize: 13 }} role="alert">{error}</div>}
      <button type="submit" className="btn p" style={{ alignSelf: 'flex-start' }} disabled={busy || code.replace(/\s/g, '').length < 6}>{busy ? 'Checking…' : 'Turn on'}</button>
    </form>
  );
}
