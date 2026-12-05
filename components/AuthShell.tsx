'use client';

// Sign-in frame from the prototype (siteNav + .authwrap/.authcard). The
// marketing links and free-trial sign-up arrive with the public site later.

import type { ReactNode } from 'react';
import Link from 'next/link';
import { Icon, Mark } from '@/components/ui';
import { useTheme } from '@/lib/theme';

const AGENT = [
  ['Windows', process.env.NEXT_PUBLIC_AGENT_WINDOWS_DOWNLOAD_URL || process.env.NEXT_PUBLIC_AGENT_WIN_URL],
  ['macOS', process.env.NEXT_PUBLIC_AGENT_MAC_URL],
  ['Linux', process.env.NEXT_PUBLIC_AGENT_LINUX_URL],
].filter((x): x is [string, string] => Boolean(x[1]));

export function AuthShell({ children, showLogin = false }: { children: ReactNode; showLogin?: boolean }) {
  const { theme, toggle } = useTheme();
  return (
    <div className="site">
      <header className="sitehd">
        <Link href="/login" className="brand" style={{ color: 'inherit', padding: 0 }} aria-label="HourKeepr">
          <span className="logo"><Mark size={23} /></span>
          <span className="disp" style={{ fontSize: 17, fontWeight: 600, letterSpacing: '-.02em' }}>HourKeepr</span>
        </Link>
        <div className="row">
          <button type="button" className="btn gh" onClick={toggle} aria-label={`Switch to ${theme === 'light' ? 'dark' : 'light'} theme`}>
            <Icon name={theme === 'light' ? 'moon' : 'sun'} size={15} />
          </button>
          {showLogin && <Link className="btn gh" href="/login" style={{ color: 'var(--ink)' }}>Log in</Link>}
        </div>
      </header>
      <div className="authwrap">
        <div className="card authcard">{children}</div>
        {AGENT.length > 0 && (
          <div className="note" style={{ textAlign: 'center', display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span>
              Employees sign in from the desktop app. Download it for{' '}
              {AGENT.map(([name, url], i) => (
                <span key={name}>{i ? ' · ' : ''}<a href={url} download>{name}</a></span>
              ))}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}

export function PasswordField({ id, value, onChange, placeholder, show, onToggle, autoComplete = 'current-password' }: {
  id: string; value: string; onChange: (v: string) => void; placeholder?: string; show: boolean; onToggle: () => void; autoComplete?: string;
}) {
  return (
    <div className="row" style={{ flexWrap: 'nowrap', gap: 0 }}>
      <input id={id} className="in" style={{ height: 46, fontSize: 15, flex: 1, borderRadius: '10px 0 0 10px' }} type={show ? 'text' : 'password'}
        value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} autoComplete={autoComplete} required />
      <button type="button" className="btn" style={{ height: 46, borderRadius: '0 10px 10px 0', borderLeft: 0 }} onClick={onToggle} aria-label={`${show ? 'Hide' : 'Show'} password`}>
        <Icon name="eye" size={16} />
      </button>
    </div>
  );
}

export function AuthError({ children }: { children: ReactNode }) {
  return (
    <div className="card" role="alert" style={{ padding: '10px 12px', borderColor: 'var(--danger-line)', background: 'var(--danger-soft)', color: 'var(--danger)', fontSize: 13 }}>
      {children}
    </div>
  );
}
