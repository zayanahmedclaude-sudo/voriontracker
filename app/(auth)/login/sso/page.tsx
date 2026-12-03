'use client';

// Finishes single sign-on. /api/auth/sso/callback puts the session token in
// the URL fragment (never sent to a server); we load the profile and sign in.

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore } from '@/store/auth';
import { AuthShell, AuthError } from '@/components/AuthShell';

export default function SsoFinishPage() {
  const router = useRouter();
  const { setAuth } = useAuthStore();
  const [error, setError] = useState('');

  useEffect(() => {
    const token = new URLSearchParams(window.location.hash.slice(1)).get('token');
    history.replaceState(null, '', '/login/sso');
    if (!token) { setError('The sign-in link is missing its session. Try again.'); return; }
    apiFetch<{ token: string; user: any }>('/api/auth', { token, expect: 'json' })
      .then((d) => {
        const u = d.user;
        window.localStorage.setItem('worktrack-last-activity-at', String(Date.now()));
        setAuth(d.token || token, { id: u.id, name: u.name || u.full_name, email: u.email, role: u.role, teamId: u.teamId ?? u.department_id ?? null });
        router.replace(u.role === 'employee' ? '/me' : '/home');
      })
      .catch((e) => setError(e?.message || 'Couldn’t finish signing in.'));
  }, [router, setAuth]);

  return (
    <AuthShell showLogin>
      {error ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <h1 style={{ fontSize: 26, margin: 0 }}>Single sign-on didn’t finish</h1>
          <AuthError>{error}</AuthError>
          <Link className="btn p" href="/login" style={{ color: '#0C0F14' }}>Back to log in</Link>
        </div>
      ) : (
        <div className="row" style={{ gap: 12 }}><span className="spin" aria-hidden="true" /><span className="sub">Signing you in…</span></div>
      )}
    </AuthShell>
  );
}
