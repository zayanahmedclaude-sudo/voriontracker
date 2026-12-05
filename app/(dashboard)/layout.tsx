'use client';

// App frame from the HourKeepr prototype (design/prototype/app.js: navHTML,
// topbar, render). The Pulse AI rail and "Ask Pulse" are added in the AI
// phase; menu items appear once their page exists. Pages a role can't open
// (Roles & access) are hidden and show the no-access page if visited.

import { apiFetch } from '@/lib/api-client';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useRouter, usePathname } from 'next/navigation';
import Link from 'next/link';
import {
  useAuthStore,
  canViewAgentDownload,
  canViewDepartmentManagement,
  canViewUserManagement,
  canMonitorAll,
  canViewSecurityPolicies,
  canViewFlags,
  canViewReports,
  getRoleLabel,
  type Role,
} from '@/store/auth';
import { Icon, Mark, Seg, UIProvider, useUI, initials, type IconName, type Command } from '@/components/ui';
import { useTimeDisplay, type TimeDisplay } from '@/lib/useTimeDisplay';
import { zoneCity, zoneShort } from '@/lib/format';
import { workspaceTimeZone } from '@/lib/shifts';
import { useTheme } from '@/lib/theme';
import { AccessProvider, shiftLabel, useAccess } from '@/lib/useAccess';
import { canUse, moduleForPath, type ModuleKey, type PermissionMap } from '@/lib/access-model';
import { canManageSecurity, isAgentTrackedRole, isPortalOnlyRole } from '@/lib/roles';
import { NoAccess } from '@/components/NoAccess';
import { AnnouncementBanner } from '@/components/AnnouncementBanner';
import { SupportSessionBanner } from '@/components/SupportSessionBanner';

const DEFAULT_IDLE_TIMEOUT_MIN = 30;
const WEB_LAST_ACTIVITY_KEY = 'worktrack-last-activity-at';


type NavEntry = { href: string; label: string; icon: IconName; show: boolean; module?: ModuleKey };
type NavGroup = { label: string; items: NavEntry[] };

/** Employee portal menu (prototype EMPNAV, plus My score). */
function portalNav(privacy: boolean): NavGroup[] {
  return [
    { label: 'My work', items: [
      { href: '/me', label: 'My day', icon: 'grid', show: true },
      { href: '/me/time', label: 'Timesheet', icon: 'lines', show: true },
      { href: '/me/shots', label: 'My screenshots', icon: 'image', show: true },
      { href: '/me/score', label: 'My score', icon: 'chart', show: true },
    ] },
    { label: 'Me', items: [
      { href: '/me/inbox', label: 'Messages', icon: 'msg', show: true },
      { href: '/me/privacy', label: 'Privacy & data', icon: 'shield', show: privacy },
    ].filter((i) => i.show) as NavEntry[] },
  ];
}

function buildNav(role: Role, perms: PermissionMap | null | undefined, privacy = true): NavGroup[] {
  if (isPortalOnlyRole(role)) return portalNav(privacy);
  const isClient = role === 'client';
  const isHr = role === 'hr';
  const isSuper = role === 'superadmin';
  const isManager = canManageSecurity(role);
  const groups: NavGroup[] = [
    // A client's start page (prototype firstPage: clients land on the portal).
    { label: 'Your account', items: [
      { href: '/portal', label: 'Team view', icon: 'eye', show: isClient, module: 'portal' },
    ] },
    { label: 'Monitor', items: [
      { href: '/home', label: 'Briefing', icon: 'grid', show: true, module: 'dashboard' },
      { href: '/live', label: 'Live', icon: 'live', show: canMonitorAll(role), module: 'live' },
      { href: '/recordings', label: 'Live recordings', icon: 'monitor', show: canMonitorAll(role), module: 'live' },
      { href: '/timeline', label: 'Timeline', icon: 'lines', show: true, module: 'timeline' },
      { href: '/screenshots', label: 'Screenshots', icon: 'image', show: !isHr, module: 'shots' },
      { href: '/review', label: 'Review queue', icon: 'flag', show: canViewFlags(role), module: 'flags' },
    ] },
    // Workforce (prototype WSNAV). Shown by role defaults until permissions load, then by the matrix.
    { label: 'Workforce', items: [
      { href: '/schedule', label: 'Schedule', icon: 'lines', show: isSuper || ['admin', 'hr', 'executive', 'qa_manager', 'qa_lead'].includes(role), module: 'schedule' },
      { href: '/timesheets', label: 'Timesheets', icon: 'file', show: !isClient, module: 'requests' },
      { href: '/projects', label: 'Projects', icon: 'grid', show: isSuper || ['admin', 'hr', 'executive', 'qa_manager'].includes(role), module: 'projects' },
      { href: '/clients', label: 'Clients', icon: 'building', show: isSuper || ['admin', 'executive'].includes(role), module: 'clients' },
    ] },
    { label: 'Insights', items: [
      { href: '/reports', label: 'Reports', icon: 'chart', show: !isClient && canViewReports(role), module: 'reports' },
      { href: '/ai-usage', label: 'AI tool usage', icon: 'msg', show: isSuper || ['admin', 'hr', 'executive'].includes(role), module: 'aiusage' },
      { href: '/integrity', label: 'Activity integrity', icon: 'alert', show: isSuper || ['admin', 'hr', 'qa_manager', 'qa_lead', 'qa'].includes(role), module: 'integrity' },
      { href: '/audit', label: 'Audit log', icon: 'file', show: isSuper, module: 'audit' },
    ] },
    { label: 'Protect', items: [
      { href: '/devices', label: 'Devices', icon: 'monitor', show: isSuper || role === 'admin', module: 'devices' },
      { href: '/incidents', label: 'Incidents', icon: 'alert', show: canMonitorAll(role), module: 'incidents' },
      { href: '/policies', label: 'Policies', icon: 'shield', show: canViewSecurityPolicies(role), module: 'policies' },
      { href: '/compliance', label: 'Privacy & compliance', icon: 'shield', show: isSuper || ['admin', 'hr'].includes(role), module: 'compliance' },
    ] },
    { label: 'Organization', items: [
      { href: '/people', label: 'People', icon: 'users', show: canViewUserManagement(role), module: 'people' },
      { href: '/teams', label: 'Teams', icon: 'building', show: canViewDepartmentManagement(role), module: 'teams' },
      { href: '/roles', label: 'Roles & access', icon: 'key', show: isSuper },
    ] },
    { label: 'System', items: [
      { href: '/health', label: 'Health', icon: 'pulse', show: isSuper, module: 'health' },
      { href: '/deploy', label: 'Deploy agent', icon: 'download', show: canViewAgentDownload(role), module: 'deploy' },
      { href: '/developers', label: 'Developers & API', icon: 'server', show: isSuper || role === 'admin', module: 'developers' },
      { href: '/start', label: 'Get started', icon: 'check', show: isManager },
      { href: '/settings', label: 'Settings', icon: 'toggle', show: isManager },
    ] },
    // Tracked staff (HR, QA) also have their own portal pages.
    { label: 'Me', items: [
      { href: '/inbox', label: 'Messages', icon: 'msg', show: true },
      { href: '/me', label: 'My day', icon: 'sun', show: isAgentTrackedRole(role) },
    ] },
  ];
  return groups
    .map((g) => ({ ...g, items: g.items.filter((i) => i.show && (!i.module || canUse(perms, i.module, 'r'))) }))
    .filter((g) => g.items.length > 0);
}

/** Pages outside the permission matrix that only some roles may open. */
const ROLE_ONLY_PAGES: Array<[string, (r: Role) => boolean]> = [
  ['/roles', (r) => r === 'superadmin'],
  ['/settings', canManageSecurity],
  ['/start', canManageSecurity],
  ['/me', isAgentTrackedRole],
];

const ROLE_ONLY_LABELS: Record<string, string> = { '/roles': 'Roles & access', '/settings': 'Settings', '/start': 'Get started', '/me': 'the employee portal' };

const DISPLAY_LABELS: Record<TimeDisplay, string> = { my: 'My time', workspace: 'Workspace time', shift: 'Shift time' };
const DISPLAY_MODES = Object.keys(DISPLAY_LABELS) as TimeDisplay[];

/** "My time / Workspace time / Shift time": which zone the app shows times in. */
function TimeDisplayPicker() {
  const td = useTimeDisplay();
  const { refresh } = useAccess();
  const [picked, setPicked] = useState<TimeDisplay | null>(null);
  const mode = picked || td.mode;
  const choose = async (label: string) => {
    const next = DISPLAY_MODES.find((m) => DISPLAY_LABELS[m] === label) || 'workspace';
    setPicked(next);
    await td.setMode(next);
    await refresh();
    setPicked(null);
  };
  const zoneOf = (m: TimeDisplay) => (m === 'my' ? td.myZone : m === 'workspace' ? td.workspaceZone : null);
  const shown = zoneOf(mode);
  return (
    <div className="stack" style={{ gap: 8 }}>
      <span className="sub">Show times in</span>
      <Seg label="Show times in" options={DISPLAY_MODES.map((m) => DISPLAY_LABELS[m])} value={DISPLAY_LABELS[mode]} onChange={(v) => { void choose(v); }} />
      <span className="note">
        {shown
          ? `${zoneCity(shown)} · ${zoneShort(shown)}`
          : 'Each person’s shift zone where a page lists people; your shift zone elsewhere.'}
      </span>
    </div>
  );
}

const isActive = (path: string, href: string) => path === href || path.startsWith(href + '/');

export default function DashboardLayout({ children }: { children: ReactNode }) {
  const { token } = useAuthStore();
  return <AccessProvider token={token}><DashboardShell>{children}</DashboardShell></AccessProvider>;
}

function DashboardShell({ children }: { children: ReactNode }) {
  const { user, token, logout, hasHydrated } = useAuthStore();
  const router = useRouter();
  const role = user?.role as Role;
  const { access } = useAccess();
  const idleTimeoutMs = (access?.settings.sessionTimeoutMin || DEFAULT_IDLE_TIMEOUT_MIN) * 60 * 1000;

  useEffect(() => {
    if (hasHydrated && (!user || !token)) {
      logout();
      router.replace('/login');
    }
  }, [hasHydrated, logout, router, token, user]);

  useEffect(() => {
    if (!hasHydrated || !token || !user) return;

    let cancelled = false;

    const validateSession = async () => {
      try {
        const response = await apiFetch<Response>('/api/auth', {
          headers: { Authorization: `Bearer ${token}` },
        });

        if (cancelled) return;

        if (response.status === 401 || response.status === 403) {
          logout();
          router.replace('/login');
        }
      } catch {
        // Ignore transient validation failures and let page-level requests retry.
      }
    };

    void validateSession();

    return () => {
      cancelled = true;
    };
  }, [hasHydrated, logout, router, token, user]);

  useEffect(() => {
    if (!hasHydrated || !token || !user) return;

    let timeoutId: number | null = null;
    let loggedOut = false;

    const getLastActivityAt = () => {
      const storedValue = window.localStorage.getItem(WEB_LAST_ACTIVITY_KEY);
      const lastActivityAt = storedValue ? Number(storedValue) : 0;
      return Number.isFinite(lastActivityAt) && lastActivityAt > 0 ? lastActivityAt : Date.now();
    };

    const forceLogout = () => {
      if (loggedOut) return;
      loggedOut = true;
      if (timeoutId) window.clearTimeout(timeoutId);
      window.localStorage.removeItem(WEB_LAST_ACTIVITY_KEY);
      logout();
      router.replace('/login');
    };

    const scheduleIdleCheck = () => {
      if (timeoutId) window.clearTimeout(timeoutId);

      const elapsed = Date.now() - getLastActivityAt();
      const remaining = idleTimeoutMs - elapsed;

      if (remaining <= 0) {
        forceLogout();
        return;
      }

      timeoutId = window.setTimeout(scheduleIdleCheck, remaining);
    };

    const markActivity = () => {
      if (loggedOut) return;
      window.localStorage.setItem(WEB_LAST_ACTIVITY_KEY, String(Date.now()));
      scheduleIdleCheck();
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        scheduleIdleCheck();
      }
    };

    const handleStorage = (event: StorageEvent) => {
      if (event.key === WEB_LAST_ACTIVITY_KEY) {
        scheduleIdleCheck();
        return;
      }

      if (event.key !== 'worktrack-auth') return;

      if (!event.newValue) {
        forceLogout();
        return;
      }

      try {
        const authState = JSON.parse(event.newValue);
        if (!authState?.state?.token || !authState?.state?.user) {
          forceLogout();
        }
      } catch {
        forceLogout();
      }
    };

    if (!window.localStorage.getItem(WEB_LAST_ACTIVITY_KEY)) {
      markActivity();
    } else {
      scheduleIdleCheck();
    }

    const activityEvents: Array<keyof WindowEventMap> = ['click', 'keydown', 'mousemove', 'scroll', 'touchstart', 'focus'];
    activityEvents.forEach((eventName) => window.addEventListener(eventName, markActivity, { passive: true }));
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('storage', handleStorage);

    return () => {
      if (timeoutId) window.clearTimeout(timeoutId);
      activityEvents.forEach((eventName) => window.removeEventListener(eventName, markActivity));
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('storage', handleStorage);
    };
  }, [hasHydrated, logout, router, token, user, idleTimeoutMs]);

  const nav = useMemo(() => (role ? buildNav(role, access?.permissions, access?.settings.privacyPageEnabled !== false) : []), [role, access]);
  const { theme, toggle } = useTheme();

  const signOut = () => {
    window.localStorage.removeItem(WEB_LAST_ACTIVITY_KEY);
    logout();
    router.replace('/login');
  };

  const commands = useMemo<Command[]>(() => [
    ...nav.flatMap((g) => g.items.map((i) => ({ label: i.label, hint: 'Workspace', icon: i.icon, run: () => router.push(i.href) }))),
    { label: theme === 'light' ? 'Switch to dark theme' : 'Switch to light theme', hint: 'Action', icon: theme === 'light' ? 'moon' : 'sun', run: toggle },
    { label: 'Sign out', hint: 'Action', icon: 'arrow', run: signOut },
  // eslint-disable-next-line react-hooks/exhaustive-deps
  ], [nav, theme]);

  if (!hasHydrated || !user || !token) return null;

  return (
    <UIProvider commands={commands}>
      <Frame nav={nav} role={role} user={user} theme={theme} onToggleTheme={toggle} onSignOut={signOut}>
        {children}
      </Frame>
    </UIProvider>
  );
}

function Frame({ nav, role, user, theme, onToggleTheme, onSignOut, children }: {
  nav: NavGroup[];
  role: Role;
  user: { name: string; email: string };
  theme: 'dark' | 'light';
  onToggleTheme: () => void;
  onSignOut: () => void;
  children: ReactNode;
}) {
  const path = usePathname() || '';
  const router = useRouter();
  const { modal, closeModal, openCommand } = useUI();
  const { access, can } = useAccess();
  const pageModule = moduleForPath(path);
  const roleOnly = ROLE_ONLY_PAGES.find(([p]) => isActive(path, p));
  const blocked = (pageModule && access && !can(pageModule, 'r')) || (roleOnly && !roleOnly[1](role));
  const firstPage = nav[0]?.items[0]?.href || '/home';
  const td = useTimeDisplay();
  const shift = access ? shiftLabel(access.settings.shiftStart, access.settings.shiftEnd, access.settings.timezone || workspaceTimeZone() || 'UTC', !!access.settings.clock24h) : null;
  const pending = access?.pendingRequests || 0;
  const pendingEmp = access?.pendingEmployeeRequests || 0;
  const unread = access?.unreadMessages || 0;
  const bellCount = pending + pendingEmp + unread;
  const portalOnly = isPortalOnlyRole(role);

  // Employees only use the portal; send them there from any other page.
  // Nothing outside the portal renders for them, and if a page's own redirect
  // (e.g. /users → /people) or an early hydration swallows router.replace,
  // fall back to a full navigation.
  const offPortal = portalOnly && !isActive(path, '/me') && !isActive(path, '/account');
  useEffect(() => {
    if (!offPortal) return;
    router.replace('/me');
    const t = setTimeout(() => {
      const p = window.location.pathname;
      if (!p.startsWith('/me') && !p.startsWith('/account')) window.location.replace('/me');
    }, 1500);
    return () => clearTimeout(t);
  }, [offPortal, router]);
  // Clients only see the pages in their own menu (the portal and what it links
  // to); a typed staff address sends them to their start page instead of
  // showing a page full of "Forbidden" errors.
  const clientPaths = useMemo(() => [...nav.flatMap((g) => g.items.map((i) => i.href)), '/account', '/invoice'], [nav]);
  const offClientArea = role === 'client' && !!access && !clientPaths.some((p) => isActive(path, p));
  useEffect(() => {
    if (offClientArea) router.replace(firstPage);
  }, [offClientArea, firstPage, router]);
  const [navOpen, setNavOpen] = useState(false);
  const roleLabel = access?.roleName || getRoleLabel(role);
  const today = td.date(new Date(), td.zone, { weekday: true, short: true });
  const todayZone = zoneShort(td.zone);

  useEffect(() => { setNavOpen(false); }, [path]);

  useEffect(() => {
    if (!navOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setNavOpen(false); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [navOpen]);

  useEffect(() => {
    const item = nav.flatMap((g) => g.items).find((i) => isActive(path, i.href));
    document.title = item ? `${item.label} · HourKeepr` : 'HourKeepr';
  }, [nav, path]);

  const openTimeDisplay = () => modal({
    title: 'Time display',
    body: <TimeDisplayPicker />,
    foot: <button type="button" className="btn p" onClick={closeModal}>Done</button>,
  });

  const openAccount = () => modal({
    title: user.name,
    body: (
      <div className="stack" style={{ gap: 16 }}>
      <div className="who">
        <span className="av" style={{ color: 'var(--lime)' }}>{initials(user.name)}</span>
        <span><b>{user.name}</b><small>{user.email} · {roleLabel}</small></span>
      </div>
      <TimeDisplayPicker />
      </div>
    ),
    foot: (
      <>
        <button type="button" className="btn" onClick={() => { closeModal(); router.push('/account'); }}>Two-step sign-in</button>
        <button type="button" className="btn" onClick={() => { closeModal(); onSignOut(); }}>Sign out</button>
        <button type="button" className="btn p" onClick={closeModal}>Close</button>
      </>
    ),
  });

  const go = (href: string) => { closeModal(); router.push(href); };
  const noteRows: Array<[IconName, string, string, string, string]> = [
    ...(pending > 0 ? [['key', 'var(--warning)', `${pending} access ${pending === 1 ? 'request is' : 'requests are'} waiting for you.`, 'Review', '/roles?tab=requests'] as [IconName, string, string, string, string]] : []),
    ...(pendingEmp > 0 ? [['card', '#B7A2FF', `${pendingEmp} employee ${pendingEmp === 1 ? 'request is' : 'requests are'} waiting for a decision.`, 'Review', '/timesheets'] as [IconName, string, string, string, string]] : []),
    ...(unread > 0 ? [['msg', '#D4F65A', `${unread} unread ${unread === 1 ? 'message' : 'messages'}.`, 'Read', portalOnly ? '/me/inbox' : '/inbox'] as [IconName, string, string, string, string]] : []),
  ];
  const openNotifications = () => modal({
    title: 'Notifications',
    body: noteRows.length
      ? <div className="list">{noteRows.map(([icon, color, text, label, href]) => (
          <div className="li" key={href}><Icon name={icon} size={16} color={color} /><span style={{ flex: 1 }}>{text}</span><button type="button" className="btn sm" onClick={() => go(href)}>{label}</button></div>
        ))}</div>
      : <div className="empty">No notifications yet. Requests and messages show up here.</div>,
    foot: <button type="button" className="btn p" onClick={closeModal}>Done</button>,
  });

  return (
    <div className="app">
      <nav className={`nav${navOpen ? ' open' : ''}`} id="nav" aria-label="Main navigation">
        <div className="brand" style={{ padding: 6 }}>
          <span className="logo"><Mark size={23} /></span>
          <span style={{ flex: 1, display: 'flex', flexDirection: 'column' }}>
            <span className="disp" style={{ fontSize: 15, fontWeight: 600 }}>{access?.settings.companyName || 'HourKeepr'}</span>
            <span className="note">{access?.settings.companyName ? 'HourKeepr workspace' : 'Workspace'}</span>
          </span>
        </div>

        {nav.map((g) => (
          <div className="navsec" key={g.label}>
            <div className="navlab">{g.label}</div>
            {g.items.map((i) => {
              const on = isActive(path, i.href);
              return (
                <Link key={i.href} href={i.href} className={`ni${on ? ' on' : ''}`} aria-current={on ? 'page' : undefined}>
                  <Icon name={i.icon} />
                  <span>{i.label}</span>
                </Link>
              );
            })}
          </div>
        ))}

        <div style={{ marginTop: 'auto', borderTop: '1px solid var(--line-soft)', paddingTop: 14, display: 'flex', alignItems: 'center', gap: 10, paddingLeft: 6 }}>
          <span className="av" style={{ color: 'var(--lime)' }}>{initials(user.name)}</span>
          <span style={{ flex: 1, display: 'flex', flexDirection: 'column' }}>
            <span style={{ fontSize: 13, fontWeight: 500 }}>{user.name}</span>
            <span className="note">{roleLabel}</span>
          </span>
          <button type="button" className="btn gh sm" aria-label="Account and sign out" onClick={openAccount}>
            <Icon name="menu" size={16} />
          </button>
        </div>
      </nav>

      <main className="main" id="main">
        <div className="wrap">
          <div className="top">
            <div className="crumb">
              <button type="button" className="btn sm mbtn" aria-label="Open menu" aria-expanded={navOpen} onClick={() => setNavOpen((v) => !v)}>
                <Icon name="menu" />
              </button>
              <span className="live"><span className="dot pulse" style={{ background: 'var(--green)' }} />Live</span>
              <span>{today}</span>
              <button type="button" className="btn gh sm mono" onClick={openTimeDisplay}
                title={`Times shown in ${td.zone} (${td.mode === 'my' ? 'my time' : td.mode === 'shift' ? 'shift time' : 'workspace time'}). Change`}
                aria-label={`Times shown in ${zoneCity(td.zone)}, ${todayZone}. Change time display`}>{todayZone}</button>
              {shift && <><span style={{ color: 'var(--line-strong)' }}>/</span>
              <span>Shift {shift}</span></>}
            </div>
            <div className="row">
              {role !== 'superadmin' && <span className="pill n"><Icon name="key" size={11} />{roleLabel}</span>}
              <button type="button" className="btn sm" onClick={onToggleTheme}
                aria-label={`Switch to ${theme === 'light' ? 'dark' : 'light'} theme`} title={`${theme === 'light' ? 'Dark' : 'Light'} theme`}>
                <Icon name={theme === 'light' ? 'moon' : 'sun'} size={15} />
              </button>
              <button type="button" className="btn sm" onClick={openCommand}>
                <Icon name="search" size={14} /><span>Search</span><span className="kbd">⌘K</span>
              </button>
              <button type="button" className="btn sm" aria-label={bellCount ? `Notifications: ${bellCount} waiting` : 'Notifications'} onClick={openNotifications} style={{ position: 'relative' }}>
                <Icon name="bell" size={15} />
                {bellCount > 0 && <span aria-hidden="true" style={{ position: 'absolute', top: 3, right: 3, width: 7, height: 7, borderRadius: '50%', background: 'var(--amber)' }} />}
              </button>
            </div>
          </div>

          <SupportSessionBanner />
          <AnnouncementBanner />
          {offPortal
            ? <div className="empty">Taking you to My day…</div>
            : offClientArea
            ? <div className="empty">Taking you to your portal…</div>
            : blocked
            ? (roleOnly && !roleOnly[1](role)
              ? <NoAccess home={firstPage} label={ROLE_ONLY_LABELS[roleOnly[0]]} />
              : <NoAccess module={pageModule || undefined} home={firstPage} />)
            : children}
        </div>
      </main>
    </div>
  );
}
