'use client';

// Landing page for a HourKeepr support session opened from the platform console
// (Support access → Open workspace). The session arrives in the URL fragment,
// which browsers never send to a server; it's stored like a normal sign-in and
// the fragment is removed from the address bar straight away.

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useAuthStore } from '@/store/auth';
import { AuthShell } from '@/components/AuthShell';

export default function SupportSessionPage() {
  const router = useRouter();
  const { setAuth } = useAuthStore();
  const [error, setError] = useState('');

  useEffect(() => {
    const m = /(?:^|&)s=([^&]+)/.exec(window.location.hash.slice(1));
    window.history.replaceState(null, '', '/support-session');
    if (!m) { setError('This link has no support session. Open the workspace again from the platform console.'); return; }
    try {
      const b64 = m[1].replace(/-/g, '+').replace(/_/g, '/');
      const session = JSON.parse(decodeURIComponent(escape(atob(b64 + '==='.slice((b64.length + 3) % 4)))));
      if (!session?.token || !session?.user) throw new Error('bad');
      setAuth(session.token, { id: session.user.id, name: session.user.name, email: session.user.email, role: session.user.role, teamId: null });
      router.replace('/home');
    } catch {
      setError('This support link couldn’t be read. Open the workspace again from the platform console.');
    }
  }, [router, setAuth]);

  return (
    <AuthShell>
      <h1 style={{ fontSize: 24, margin: 0 }}>{error ? 'Support session' : 'Opening the workspace…'}</h1>
      {error ? <p className="sub" style={{ margin: 0 }}>{error}</p> : <span className="spin" aria-label="Loading" />}
    </AuthShell>
  );
}
