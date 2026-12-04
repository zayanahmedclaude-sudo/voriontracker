'use client';

// Accept a staff invite: choose a password. Two-step setup follows on the
// first sign-in.

import { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Icon } from '@/components/ui';
import { PasswordField } from '@/components/AuthShell';
import { PlatformAuthShell, PlatError, PLAT_RED } from '@/components/platform/PlatformAuthShell';
import { pfetch } from '@/lib/platform/client';

function InviteForm() {
  const token = useSearchParams().get('token') || '';
  const [who, setWho] = useState<{ email: string; name: string; role: string } | null>(null);
  const [error, setError] = useState('');
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  useEffect(() => {
    if (!token) { setError('This invite link is incomplete. Open the full link from your email.'); return; }
    pfetch(`/api/platform/invite?token=${encodeURIComponent(token)}`).then(setWho).catch((e) => setError(e.message));
  }, [token]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (pw.length < 12) { setError('Choose a password with at least 12 characters.'); return; }
    if (pw !== pw2) { setError('The two passwords don’t match.'); return; }
    setBusy(true); setError('');
    try { await pfetch('/api/platform/invite', { method: 'POST', json: { token, password: pw } }); setDone(true); }
    catch (err: any) { setError(err.message); } finally { setBusy(false); }
  }

  return (
    <PlatformAuthShell>
      {done ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div className="row" style={{ gap: 8, color: 'var(--green)' }}><Icon name="check" size={16} />Password saved</div>
          <p className="sub" style={{ margin: 0 }}>Sign in now. You’ll set up two-step sign-in with an authenticator app on the way.</p>
          <Link className="btn" href="/platform/login" style={{ height: 46, background: PLAT_RED, borderColor: PLAT_RED, color: '#0C0F14', fontWeight: 600 }}>Go to staff sign-in</Link>
        </div>
      ) : (
        <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div>
            <h1 style={{ fontSize: 26, margin: 0 }}>Join the HourKeepr platform team</h1>
            {who && <p className="sub" style={{ margin: '8px 0 0' }}>{who.name} · {who.email} · {who.role}</p>}
          </div>
          {error && <PlatError>{error}</PlatError>}
          {who && (
            <>
              <div className="fld">
                <label htmlFor="iv-p">Choose a password</label>
                <PasswordField id="iv-p" value={pw} onChange={setPw} show={show} onToggle={() => setShow((v) => !v)} placeholder="At least 12 characters" autoComplete="new-password" />
              </div>
              <div className="fld">
                <label htmlFor="iv-p2">Type it again</label>
                <PasswordField id="iv-p2" value={pw2} onChange={setPw2} show={show} onToggle={() => setShow((v) => !v)} autoComplete="new-password" />
              </div>
              <button type="submit" className="btn" style={{ height: 46, background: PLAT_RED, borderColor: PLAT_RED, color: '#0C0F14', fontWeight: 600 }} disabled={busy}>
                {busy ? 'Saving…' : 'Save password'}
              </button>
            </>
          )}
        </form>
      )}
    </PlatformAuthShell>
  );
}

export default function PlatformInvitePage() {
  return <Suspense fallback={null}><InviteForm /></Suspense>;
}
