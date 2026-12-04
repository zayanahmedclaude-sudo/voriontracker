// Permission model shared by the server and the browser (no database code).
//
// Each built-in role keeps the access it had before roles became editable;
// DEFAULT_PERMISSIONS below mirrors the inline checks in app/api/** and the
// old nav rules. A role's stored permissions can only remove operations from
// its defaults (custom roles: from their base role's defaults), because the
// inline checks in each route still decide everything the matrix doesn't.

import type { Role } from './roles';

export type Op = 'c' | 'r' | 'u' | 'd';
export type ModuleKey =
  | 'dashboard' | 'live' | 'timeline' | 'shots' | 'flags'
  | 'reports' | 'audit'
  | 'devices' | 'incidents' | 'policies'
  | 'people' | 'teams' | 'requests'
  | 'schedule' | 'projects'
  | 'clients' | 'portal'
  | 'aiusage' | 'integrity' | 'compliance'
  | 'health' | 'deploy' | 'developers';

export type PermissionMap = Partial<Record<ModuleKey, string>>;

export type ModuleDef = { key: ModuleKey; label: string; hint: string; ops: string; opHints?: Partial<Record<Op, string>> };

export const MODULE_GROUPS: Array<{ label: string; modules: ModuleDef[] }> = [
  { label: 'Monitor', modules: [
    { key: 'dashboard', label: 'Briefing', hint: 'Team overview and live status', ops: 'r' },
    { key: 'live', label: 'Live monitor', hint: 'Watch sessions, send alerts', ops: 'cr', opHints: { c: 'Start live views and send alerts', r: 'Watch live sessions and recordings' } },
    { key: 'timeline', label: 'Timeline', hint: 'Hours, idle and breaks', ops: 'r' },
    { key: 'shots', label: 'Screenshots', hint: 'Captures and search', ops: 'rd', opHints: { d: 'Delete screenshots' } },
    { key: 'flags', label: 'Review queue', hint: 'Flags and resolutions', ops: 'cru', opHints: { c: 'Flag a screenshot', u: 'Resolve, dismiss or escalate flags' } },
  ] },
  { label: 'Workforce', modules: [
    { key: 'schedule', label: 'Schedule', hint: 'Shifts, attendance, adherence', ops: 'ru', opHints: { r: 'See shifts and attendance', u: 'Edit shifts, publish weeks, mark leave' } },
    // Key stays 'requests' (Phase 3) so saved custom roles keep their setting.
    { key: 'requests', label: 'Timesheets', hint: 'Manual time, corrections, leave, swaps, disputes, deletions', ops: 'cru', opHints: { c: 'Add manual time', r: 'See requests from employees', u: 'Approve or deny them' } },
    { key: 'projects', label: 'Projects', hint: 'Projects, tasks and tracked time', ops: 'crud' },
  ] },
  { label: 'Clients', modules: [
    { key: 'clients', label: 'Clients', hint: 'Accounts, hours, assigned staff, billing and invoices', ops: 'crud', opHints: { c: 'Add clients and create invoices', r: 'See clients, hours and billing', u: 'Change hours, rates, staff and portal users', d: 'Delete clients and void invoices' } },
    { key: 'portal', label: 'Client portal', hint: 'A client’s read-only view of their own staff, hours and invoices', ops: 'r', opHints: { r: 'Open the client portal (staff see a preview of any client)' } },
  ] },
  { label: 'Insights', modules: [
    { key: 'reports', label: 'Reports', hint: 'Analytics and exports', ops: 'r' },
    { key: 'aiusage', label: 'AI tool usage', hint: 'Which AI tools people use, approved and blocked tools', ops: 'cru', opHints: { c: 'Add AI tools to the list', r: 'See AI tool usage by person and team', u: 'Approve, block or edit tools' } },
    { key: 'integrity', label: 'Activity integrity', hint: 'Jiggler and auto-clicker reviews', ops: 'ru', opHints: { r: 'See integrity flags and their evidence', u: 'Clear or confirm flags, change sensitivity' } },
    { key: 'audit', label: 'Audit log', hint: 'Who exported what', ops: 'r' },
  ] },
  { label: 'Protect', modules: [
    { key: 'devices', label: 'Devices', hint: 'Approve, assign, revoke', ops: 'crud' },
    { key: 'incidents', label: 'Incidents', hint: 'Device and security alerts', ops: 'ru', opHints: { u: 'Resolve, snooze or investigate' } },
    { key: 'policies', label: 'Security policies', hint: 'App and website rules', ops: 'crud' },
    { key: 'compliance', label: 'Privacy & compliance', hint: 'Notices, consent, retention, legal holds, data requests', ops: 'ru', opHints: { r: 'See the compliance summary, consent and data requests', u: 'Change retention, publish notices, place holds, handle data requests' } },
  ] },
  { label: 'Organization', modules: [
    { key: 'people', label: 'People', hint: 'Users and assignments', ops: 'crud' },
    { key: 'teams', label: 'Teams', hint: 'Departments', ops: 'crud' },
  ] },
  { label: 'System', modules: [
    { key: 'health', label: 'System health', hint: 'Services and uptime', ops: 'r' },
    { key: 'deploy', label: 'Deploy agent', hint: 'Installers and enrollment', ops: 'r' },
    { key: 'developers', label: 'Developers & API', hint: 'API keys and webhooks', ops: 'crud', opHints: { c: 'Create API keys and webhooks', r: 'See keys, webhooks and deliveries', u: 'Edit webhooks, send test events', d: 'Revoke keys and delete webhooks' } },
  ] },
];

export const MODULES: ModuleDef[] = MODULE_GROUPS.flatMap((g) => g.modules);
export const MODULE_KEYS = MODULES.map((m) => m.key);
export const moduleDef = (key: string) => MODULES.find((m) => m.key === key);

export const BUILT_IN_ROLES: Role[] = ['superadmin', 'admin', 'hr', 'executive', 'client', 'qa_manager', 'qa_lead', 'qa', 'employee'];

export const ROLE_DESCRIPTIONS: Record<Role, string> = {
  superadmin: 'Full control of the workspace and security.',
  admin: 'Runs day-to-day operations: devices, policies and people.',
  hr: 'Manages people records and teams.',
  executive: 'Reads reports and team performance.',
  client: 'Sees only the employees assigned to their account.',
  qa_manager: 'Owns the review process across every team.',
  qa_lead: 'Reviews and flags activity.',
  qa: 'Reviews screenshots and activity.',
  employee: 'Sees their own time, activity and screenshots.',
};

/** Whose data a role can see. Fixed by the built-in role (custom roles inherit it). */
export const ROLE_SCOPE: Record<Role, string> = {
  superadmin: 'Everyone',
  admin: 'Everyone',
  hr: 'Everyone',
  executive: 'Everyone',
  client: 'Assigned people',
  qa_manager: 'Everyone',
  qa_lead: 'Everyone',
  qa: 'Everyone',
  employee: 'Only themselves',
};

const ALL = Object.fromEntries(MODULES.map((m) => [m.key, m.ops])) as PermissionMap;

export const DEFAULT_PERMISSIONS: Record<Role, PermissionMap> = {
  superadmin: ALL,
  admin: {
    dashboard: 'r', live: 'cr', timeline: 'r', shots: 'r', flags: 'ru', reports: 'r',
    devices: 'cru', incidents: 'ru', policies: 'crud', people: 'cru', teams: 'cru', requests: 'cru', deploy: 'r',
    schedule: 'ru', projects: 'crud', clients: 'crud', portal: 'r',
    aiusage: 'cru', integrity: 'ru', compliance: 'ru', developers: 'crud',
  },
  hr: { dashboard: 'r', timeline: 'r', reports: 'r', people: 'cru', teams: 'cru', requests: 'cru', schedule: 'ru', projects: 'r', aiusage: 'r', integrity: 'r', compliance: 'r' },
  executive: { dashboard: 'r', live: 'r', timeline: 'r', shots: 'r', flags: 'ru', reports: 'r', incidents: 'ru', policies: 'r', schedule: 'r', projects: 'r', clients: 'r', portal: 'r', aiusage: 'r' },
  client: { dashboard: 'r', timeline: 'r', shots: 'r', portal: 'r' },
  qa_manager: { dashboard: 'r', live: 'cr', timeline: 'r', shots: 'r', flags: 'cru', reports: 'r', incidents: 'ru', deploy: 'r', schedule: 'r', projects: 'r', integrity: 'ru' },
  qa_lead: { dashboard: 'r', live: 'r', timeline: 'r', shots: 'r', flags: 'cru', reports: 'r', incidents: 'ru', schedule: 'r', integrity: 'r' },
  qa: { dashboard: 'r', live: 'r', timeline: 'r', shots: 'r', flags: 'ru', reports: 'r', incidents: 'ru', integrity: 'r' },
  employee: { dashboard: 'r', timeline: 'r', shots: 'r' },
};

/** Keep only known modules and ops that the base role allows by default. */
export function clampPermissions(input: unknown, baseRole: Role): PermissionMap {
  const base = DEFAULT_PERMISSIONS[baseRole] || {};
  const src = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const out: PermissionMap = {};
  for (const m of MODULES) {
    const allowed = base[m.key] || '';
    // A module added after the role was saved keeps the base role's default.
    const want = typeof src[m.key] === 'string' ? String(src[m.key]) : (m.key in src ? '' : allowed);
    out[m.key] = 'crud'.split('').filter((o) => allowed.includes(o) && want.includes(o)).join('');
  }
  return out;
}

/** Permissions a role really has: stored overrides, or the base role's defaults. */
export function effectivePermissions(baseRole: Role, stored: unknown | null | undefined): PermissionMap {
  if (baseRole === 'superadmin') return { ...ALL };
  if (stored == null) return { ...(DEFAULT_PERMISSIONS[baseRole] || {}) };
  return clampPermissions(stored, baseRole);
}

/**
 * The matrix only takes access away. An operation is refused when the base
 * role has it by default and the effective permissions removed it; anything
 * else is left to the route's own checks.
 */
export function matrixAllows(baseRole: Role, effective: PermissionMap, module: ModuleKey, op: Op) {
  const base = DEFAULT_PERMISSIONS[baseRole]?.[module] || '';
  if (!base.includes(op)) return true;
  return (effective[module] || '').includes(op);
}

/** Browser-side check: can this person use the page or action at all? */
export function canUse(effective: PermissionMap | null | undefined, module: ModuleKey, op: Op = 'r') {
  if (!effective) return true; // not loaded yet: fall back to the old role rules
  return (effective[module] || '').includes(op);
}

/** Dashboard path → module, for nav and the no-access page. */
export const PAGE_MODULES: Array<[string, ModuleKey]> = [
  ['/home', 'dashboard'], ['/live', 'live'], ['/recordings', 'live'], ['/timeline', 'timeline'], ['/screenshots', 'shots'],
  ['/review', 'flags'], ['/reports', 'reports'], ['/audit', 'audit'], ['/devices', 'devices'],
  ['/incidents', 'incidents'], ['/policies', 'policies'], ['/people', 'people'], ['/teams', 'teams'],
  ['/health', 'health'], ['/deploy', 'deploy'], ['/requests', 'requests'], ['/timesheets', 'requests'],
  ['/schedule', 'schedule'], ['/projects', 'projects'], ['/clients', 'clients'], ['/portal', 'portal'],
  ['/ai-usage', 'aiusage'], ['/integrity', 'integrity'], ['/compliance', 'compliance'], ['/developers', 'developers'],
];

export function moduleForPath(path: string): ModuleKey | null {
  const hit = PAGE_MODULES.find(([p]) => path === p || path.startsWith(p + '/'));
  return hit ? hit[1] : null;
}

/** API route + method → the permission it needs. Routes not listed keep only their own checks. */
const API_RULES: Array<[RegExp, Partial<Record<string, [ModuleKey, Op]>>]> = [
  [/^\/api\/dashboard\/live-status$/, { GET: ['dashboard', 'r'] }],
  [/^\/api\/live\/request$/, { GET: ['live', 'r'], POST: ['live', 'c'], PATCH: ['live', 'c'] }],
  [/^\/api\/live\/(viewer-token|agents)$/, { GET: ['live', 'r'], POST: ['live', 'r'] }],
  [/^\/api\/live\/stop$/, { POST: ['live', 'c'] }],
  [/^\/api\/alerts$/, { POST: ['live', 'c'] }],
  [/^\/api\/recordings$/, { GET: ['live', 'r'] }],
  [/^\/api\/live-recordings$/, { GET: ['live', 'r'], POST: ['live', 'c'], DELETE: ['live', 'c'] }],
  [/^\/api\/timeline\/export$/, { GET: ['timeline', 'r'] }],
  [/^\/api\/screenshots(\/[^/]+)?$/, { GET: ['shots', 'r'], DELETE: ['shots', 'd'] }],
  [/^\/api\/screenshot-flags$/, { GET: ['flags', 'r'], POST: ['flags', 'c'] }],
  [/^\/api\/screenshot-flags\/[^/]+$/, { PATCH: ['flags', 'u'] }],
  [/^\/api\/reports$/, { GET: ['reports', 'r'] }],
  [/^\/api\/export-access-logs$/, { GET: ['audit', 'r'] }],
  [/^\/api\/devices$/, { GET: ['devices', 'r'], POST: ['devices', 'c'], PATCH: ['devices', 'u'], DELETE: ['devices', 'd'] }],
  [/^\/api\/devices\/pending$/, { GET: ['devices', 'r'], POST: ['devices', 'u'] }],
  [/^\/api\/incidents$/, { GET: ['incidents', 'r'], POST: ['incidents', 'u'] }],
  [/^\/api\/security-events$/, { GET: ['incidents', 'r'] }],
  [/^\/api\/(policies|blocked\/apps|blocked\/websites|security\/policies)(\/[^/]+)?$/, { GET: ['policies', 'r'], POST: ['policies', 'c'], PUT: ['policies', 'u'], PATCH: ['policies', 'u'], DELETE: ['policies', 'd'] }],
  // GET /api/users is not gated: other pages (Screenshots, Timeline, Teams) use it
  // for their person pickers; the route's own role checks decide what it returns.
  [/^\/api\/users$/, { POST: ['people', 'c'], PATCH: ['people', 'u'], PUT: ['people', 'u'], DELETE: ['people', 'd'] }],
  [/^\/api\/users\/(toggle-status|reset-password|resend-invitation|resend-verification)$/, { POST: ['people', 'u'], PATCH: ['people', 'u'], PUT: ['people', 'u'] }],
  // GET /api/departments stays readable for every signed-in role: People, Policies
  // and Timeline use it for their pickers (it only lists team names).
  [/^\/api\/departments$/, { POST: ['teams', 'c'], PATCH: ['teams', 'u'], PUT: ['teams', 'u'], DELETE: ['teams', 'd'] }],
  [/^\/api\/requests$/, { GET: ['requests', 'r'], POST: ['requests', 'c'], PATCH: ['requests', 'u'] }],
  [/^\/api\/schedule$/, { GET: ['schedule', 'r'], PUT: ['schedule', 'u'], POST: ['schedule', 'u'] }],
  [/^\/api\/projects$/, { GET: ['projects', 'r'], POST: ['projects', 'c'], PATCH: ['projects', 'u'], DELETE: ['projects', 'd'] }],
  [/^\/api\/clients$/, { GET: ['clients', 'r'], POST: ['clients', 'c'], PATCH: ['clients', 'u'], DELETE: ['clients', 'd'] }],
  [/^\/api\/clients\/invoices$/, { GET: ['clients', 'r'], POST: ['clients', 'c'], PATCH: ['clients', 'd'] }],
  [/^\/api\/portal(\/invoice)?$/, { GET: ['portal', 'r'] }],
  [/^\/api\/portal\/screenshots$/, { GET: ['shots', 'r'] }],
  [/^\/api\/ai-usage(\/tools)?$/, { GET: ['aiusage', 'r'], POST: ['aiusage', 'c'], PATCH: ['aiusage', 'u'], DELETE: ['aiusage', 'u'] }],
  [/^\/api\/integrity$/, { GET: ['integrity', 'r'], PATCH: ['integrity', 'u'], PUT: ['integrity', 'u'] }],
  [/^\/api\/compliance(\/[a-z-]+)?$/, { GET: ['compliance', 'r'], POST: ['compliance', 'u'], PATCH: ['compliance', 'u'], PUT: ['compliance', 'u'], DELETE: ['compliance', 'u'] }],
  [/^\/api\/developers\/(keys|webhooks)$/, { GET: ['developers', 'r'], POST: ['developers', 'c'], PATCH: ['developers', 'u'], DELETE: ['developers', 'd'] }],
  [/^\/api\/developers\/(deliveries|test)$/, { GET: ['developers', 'r'], POST: ['developers', 'u'] }],
  [/^\/api\/alert-rules$/, { GET: ['incidents', 'r'], PUT: ['incidents', 'u'] }],
  [/^\/api\/health\/details$/, { GET: ['health', 'r'] }],
  [/^\/api\/agent\/download$/, { GET: ['deploy', 'r'] }],
];

export function permissionForRequest(pathname: string, method: string): [ModuleKey, Op] | null {
  const path = pathname.replace(/\/+$/, '');
  for (const [re, methods] of API_RULES) {
    if (re.test(path)) return methods[method.toUpperCase()] || null;
  }
  return null;
}

/**
 * Reads that must follow the role's permissions even when the base role's
 * defaults don't include them (the matrix normally only removes rights).
 * These return data a role's menu says it can't see, and nothing in the
 * desktop agent calls them. Daily report data (used by the Briefing and the
 * timeline) stays with the route's own checks.
 */
export function strictPermissionForRequest(pathname: string, method: string, search = ''): [ModuleKey, Op] | null {
  if (method.toUpperCase() !== 'GET') return null;
  const path = pathname.replace(/\/+$/, '');
  if (/^\/api\/screenshots(\/[^/]+)?$/.test(path)) return ['shots', 'r'];
  if (path === '/api/screenshot-flags') return ['flags', 'r'];
  if (path === '/api/requests') return ['requests', 'r'];
  if (path === '/api/schedule') return ['schedule', 'r'];
  if (path === '/api/projects') return ['projects', 'r'];
  if (path === '/api/clients' || path === '/api/clients/invoices') return ['clients', 'r'];
  // The portal follows the matrix for every role; its screenshots also need Screenshots → View
  // (the route checks the portal right as well).
  if (path === '/api/portal' || path === '/api/portal/invoice') return ['portal', 'r'];
  if (path === '/api/portal/screenshots') return ['shots', 'r'];
  if (/^\/api\/ai-usage(\/tools)?$/.test(path)) return ['aiusage', 'r'];
  if (path === '/api/integrity') return ['integrity', 'r'];
  if (/^\/api\/compliance(\/[a-z-]+)?$/.test(path)) return ['compliance', 'r'];
  if (/^\/api\/developers\/(keys|webhooks|deliveries)$/.test(path)) return ['developers', 'r'];
  if (path === '/api/reports') {
    const type = new URLSearchParams(search).get('type');
    if (type === 'weekly' || type === 'monthly') return ['reports', 'r'];
  }
  return null;
}

export const opLabel = (o: Op) => ({ c: 'Create', r: 'View', u: 'Change', d: 'Delete' })[o];
