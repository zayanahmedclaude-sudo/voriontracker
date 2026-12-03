'use client';

import { apiFetch } from '@/lib/api-client';
import { FormEvent, Suspense, useMemo, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { AuthShell, AuthError, PasswordField } from '@/components/AuthShell';
import { Icon } from '@/components/ui';

function ResetPasswordForm() {
  const searchParams = useSearchParams();
  const token = useMemo(() => searchParams.get('token') || '', [searchParams]);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const [loading, setLoading] = useState(false);
  const [show, setShow] = useState(false);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setError('');
    if (!token) { setError('This reset link is missing its token. Request a new link.'); return; }
    if (password.length < 8) { setError('Use at least 8 characters.'); return; }
    if (password !== confirm) { setError('Passwords don’t match.'); return; }
    setLoading(true);
    try {
      const response = await apiFetch<Response>('/api/auth/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, password }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) { setError(data?.error || 'Couldn’t reset the password.'); return; }
      setDone(true);
    } catch {
      setError('Network error. Please try again.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <AuthShell showLogin>
      {done ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12, alignItems: 'flex-start' }}>
          <Icon name="check" size={24} color="#D4F65A" />
          <h1 style={{ fontSize: 26, margin: 0 }}>Password updated</h1>
          <p className="sub" style={{ margin: 0 }}>You can log in with your new password now.</p>
          <Link className="btn p" href="/login" style={{ color: '#0C0F14' }}>Log in</Link>
        </div>
      ) : (
        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div>
            <h1 style={{ fontSize: 28, margin: 0 }}>Choose a new password</h1>
            <p className="sub" style={{ margin: '8px 0 0' }}>Use at least 8 characters.</p>
          </div>
          {error && <AuthError>{error}</AuthError>}
          <div className="fld">
            <label htmlFor="rs-p">New password</label>
            <PasswordField id="rs-p" value={password} onChange={setPassword} placeholder="At least 8 characters" show={show} onToggle={() => setShow((v) => !v)} autoComplete="new-password" />
          </div>
          <div className="fld">
            <label htmlFor="rs-c">Confirm password</label>
            <PasswordField id="rs-c" value={confirm} onChange={setConfirm} placeholder="Type it again" show={show} onToggle={() => setShow((v) => !v)} autoComplete="new-password" />
          </div>
          <button type="submit" className="btn p" style={{ height: 46 }} disabled={loading}>{loading ? 'Saving…' : 'Save password'}</button>
        </form>
      )}
    </AuthShell>
  );
}

export default function ResetPasswordPage() {
  return (
    <Suspense fallback={null}>
      <ResetPasswordForm />
    </Suspense>
  );
}
