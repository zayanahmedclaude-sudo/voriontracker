'use client';

import { apiFetch } from '@/lib/api-client';
import { FormEvent, Suspense, useMemo, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { AuthShell, AuthError } from '@/components/AuthShell';
import { Icon } from '@/components/ui';

function ForgotPasswordForm() {
  const searchParams = useSearchParams();
  const initialEmail = useMemo(() => searchParams.get('email') || '', [searchParams]);
  const [email, setEmail] = useState(initialEmail);
  const [error, setError] = useState('');
  const [sent, setSent] = useState(false);
  const [loading, setLoading] = useState(false);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!/@/.test(email)) { setError('Enter the email you log in with.'); return; }
    setError('');
    setLoading(true);
    try {
      const response = await apiFetch<Response>('/api/auth/forgot-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) { setError(data?.error || 'Unable to send a reset link.'); return; }
      setSent(true);
    } catch {
      setError('Network error. Please try again.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <AuthShell showLogin>
      {sent ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12, alignItems: 'flex-start' }}>
          <Icon name="send" size={24} color="#D4F65A" />
          <h1 style={{ fontSize: 26, margin: 0 }}>Check your email</h1>
          <p className="sub" style={{ margin: 0 }}>If an account exists for <b style={{ color: 'var(--ink)' }}>{email}</b>, a reset link is on its way.</p>
          <Link className="btn gh sm" href="/login" style={{ color: 'var(--ink2)' }}>Back to log in</Link>
        </div>
      ) : (
        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div>
            <h1 style={{ fontSize: 28, margin: 0 }}>Reset your password</h1>
            <p className="sub" style={{ margin: '8px 0 0' }}>We’ll email you a link to choose a new one.</p>
          </div>
          {error && <AuthError>{error}</AuthError>}
          <div className="fld">
            <label htmlFor="fg-e">Work email</label>
            <input id="fg-e" className="in" style={{ height: 46, fontSize: 15 }} type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" autoFocus required />
          </div>
          <button type="submit" className="btn p" style={{ height: 46 }} disabled={loading}>{loading ? 'Sending…' : 'Send reset link'}</button>
          <Link className="btn gh sm" href="/login" style={{ color: 'var(--ink2)', alignSelf: 'flex-start' }}>← Back to log in</Link>
        </form>
      )}
    </AuthShell>
  );
}

export default function ForgotPasswordPage() {
  return (
    <Suspense fallback={null}>
      <ForgotPasswordForm />
    </Suspense>
  );
}
