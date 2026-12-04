'use client';

// Frame for the staff sign-in and invite pages (prototype pPlatLogin):
// red "restricted" accent so it never looks like the customer login.

import type { ReactNode } from 'react';
import Link from 'next/link';
import { Icon } from '@/components/ui';
import { useTheme } from '@/lib/theme';

export const PLAT_RED = '#FF8A8A';

export function PlatformAuthShell({ children }: { children: ReactNode }) {
  const { theme, toggle } = useTheme();
  return (
    <div className="site plat">
      <header className="sitehd">
        <Link href="/platform/login" className="brand" style={{ color: 'inherit', padding: 0 }} aria-label="HourKeepr Platform">
          <span className="logo" style={{ background: PLAT_RED }}><Icon name="globe" size={18} color="#0C0F14" /></span>
          <span className="disp" style={{ fontSize: 17, fontWeight: 600 }}>HourKeepr Platform</span>
        </Link>
        <button type="button" className="btn gh" onClick={toggle} aria-label={`Switch to ${theme === 'light' ? 'dark' : 'light'} theme`}>
          <Icon name={theme === 'light' ? 'moon' : 'sun'} size={15} />
        </button>
      </header>
      <div className="authwrap">
        <div className="card authcard" style={{ borderColor: '#4A2A2E' }}>{children}</div>
        <div className="note" style={{ textAlign: 'center' }}>Every staff sign-in and support session is recorded in the platform audit.</div>
      </div>
    </div>
  );
}

export function PlatError({ children }: { children: ReactNode }) {
  return (
    <div className="card" role="alert" style={{ padding: '10px 12px', borderColor: '#4A2A2E', background: '#1E1214', color: '#FFB4B4', fontSize: 13 }}>
      {children}
    </div>
  );
}
