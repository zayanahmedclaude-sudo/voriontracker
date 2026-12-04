'use client';

// Platform console shell (prototype PNAV). Only pages that exist are listed;
// the rest of PNAV is added as each page is built (PHASE7_PLAN.md, P3–P5).

import { useEffect, useState, type ReactNode } from 'react';
import { StaffCtx } from '@/components/platform/StaffContext';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { Icon, UIProvider, initials, type IconName } from '@/components/ui';
import { PLAT_RED } from '@/components/platform/PlatformAuthShell';
import { pfetch, type StaffMe } from '@/lib/platform/client';
import { useTheme } from '@/lib/theme';

type NavItem = { href: string; label: string; icon: IconName; need?: StaffMe['permissions'][number] };
const PNAV: Array<{ label: string; items: NavItem[] }> = [
  { label: 'Command', items: [
    { href: '/platform/overview', label: 'Overview', icon: 'grid', need: 'view_tenants' },
    { href: '/platform/tenants', label: 'Tenants', icon: 'globe', need: 'view_tenants' },
    { href: '/platform/billing', label: 'Plans & billing', icon: 'card', need: 'view_tenants' },
    { href: '/platform/usage', label: 'Usage & cost', icon: 'chart', need: 'view_tenants' },
  ] },
  { label: 'Customers', items: [
    { href: '/platform/support', label: 'Support access', icon: 'lock', need: 'support_sessions' },
    { href: '/platform/announcements', label: 'Announcements', icon: 'mega', need: 'view_tenants' },
  ] },
  { label: 'Operations', items: [
    { href: '/platform/health', label: 'Platform health', icon: 'server', need: 'platform_health' },
    { href: '/platform/flags', label: 'Feature flags', icon: 'toggle', need: 'feature_flags' },
  ] },
  { label: 'Governance', items: [
    { href: '/platform/staff', label: 'Staff & access', icon: 'key', need: 'manage_staff' },
    { href: '/platform/audit', label: 'Platform audit', icon: 'file' },
  ] },
  { label: 'Settings', items: [
    { href: '/platform/settings', label: 'Platform settings', icon: 'menu' },
  ] },
];

export default function PlatformConsoleLayout({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<StaffMe | null>(null);
  const [error, setError] = useState('');
  const [navOpen, setNavOpen] = useState(false);
  const path = usePathname();
  const router = useRouter();
  const { theme, toggle } = useTheme();

  useEffect(() => {
    pfetch<{ staff: StaffMe }>('/api/platform/me').then((d) => setMe(d.staff)).catch((e) => { if (e.status !== 401) setError(e.message); });
  }, []);
  useEffect(() => { setNavOpen(false); }, [path]);

  const signOut = async () => {
    await pfetch('/api/platform/auth', { method: 'DELETE' }).catch(() => {});
    router.replace('/platform/login');
  };

  if (!me) {
    return (
      <div className="authwrap" style={{ minHeight: '100vh' }}>
        {error ? <div className="card pad" role="alert" style={{ maxWidth: 480 }}>{error}</div> : <span className="spin" aria-label="Loading" />}
      </div>
    );
  }

  const groups = PNAV.map((g) => ({ ...g, items: g.items.filter((i) => !i.need || me.permissions.includes(i.need)) })).filter((g) => g.items.length);
  const current = groups.flatMap((g) => g.items).find((i) => path === i.href || path.startsWith(`${i.href}/`));

  return (
    <StaffCtx.Provider value={me}>
      <UIProvider commands={groups.flatMap((g) => g.items.map((i) => ({ label: i.label, icon: i.icon, run: () => router.push(i.href) })))}>
        <div className="app">
          <nav className={`nav${navOpen ? ' open' : ''}`} aria-label="Platform navigation">
            <div className="brand" style={{ padding: 6 }}>
              <span className="logo" style={{ background: PLAT_RED }}><Icon name="globe" size={18} color="#0C0F14" /></span>
              <span style={{ flex: 1, display: 'flex', flexDirection: 'column' }}>
                <span className="disp" style={{ fontSize: 15, fontWeight: 600 }}>HourKeepr Platform</span>
                <span className="note">Staff console</span>
              </span>
            </div>
            {groups.map((g) => (
              <div className="navsec" key={g.label}>
                <div className="navlab">{g.label}</div>
                {g.items.map((i) => {
                  const on = current?.href === i.href;
                  return (
                    <Link key={i.href} href={i.href} className={`ni${on ? ' on' : ''}`} aria-current={on ? 'page' : undefined}>
                      <Icon name={i.icon} /><span>{i.label}</span>
                    </Link>
                  );
                })}
              </div>
            ))}
            <div style={{ marginTop: 'auto', borderTop: '1px solid #1F2530', paddingTop: 14, display: 'flex', alignItems: 'center', gap: 10, paddingLeft: 6 }}>
              <span className="av" style={{ color: PLAT_RED }}>{initials(me.name)}</span>
              <span style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0 }}>
                <span style={{ fontSize: 13, fontWeight: 500 }}>{me.name}</span>
                <span className="note">{me.roleName}</span>
              </span>
              <button type="button" className="btn gh sm" onClick={signOut}>Sign out</button>
            </div>
          </nav>
          <main className="main" id="main">
            <div className="wrap">
              <div className="top">
                <div className="crumb">
                  <button type="button" className="btn sm mbtn" aria-label="Open menu" aria-expanded={navOpen} onClick={() => setNavOpen((v) => !v)}>
                    <Icon name="menu" size={16} />
                  </button>
                  <span className="pill r"><Icon name="lock" size={11} />Platform</span>
                  <span className="sub">{current?.label || 'Console'}</span>
                </div>
                <div className="row">
                  <button type="button" className="btn sm" onClick={toggle} aria-label={`Switch to ${theme === 'light' ? 'dark' : 'light'} theme`}>
                    <Icon name={theme === 'light' ? 'moon' : 'sun'} size={14} />
                  </button>
                </div>
              </div>
              {children}
            </div>
          </main>
        </div>
      </UIProvider>
    </StaffCtx.Provider>
  );
}
