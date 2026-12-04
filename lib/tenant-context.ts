// Tenant context: which workspace the current request or job runs for.
//
// SERVER ONLY (uses node:async_hooks). Never import this from a client
// component; lib/shifts.ts is shared with the browser, so it receives the
// resolver through registerWorkspaceResolver() below instead of importing this.
//
// The id lives in an AsyncLocalStorage, so it follows awaits, timers and
// promise chains started inside runWithWorkspace() and never leaks to another
// request running at the same time. In-process caches (settings, access roles,
// capture-health throttles, the workspace shift in lib/shifts) key their
// entries by currentWorkspaceId().
//
// Phase 7.1: every tenant API route export is wrapped in tenantRoute() (see
// tests/tenant-routes.test.js), which gives the request an unbound holder.
// getTokenFromRequest (lib/auth.ts) binds it to the token's `ws`, and
// getDevicePrincipal (lib/device-auth.ts) to the device row's workspace_id.
// Cron/job loops call runWithWorkspace() per workspace. Code outside any
// context still falls back to the default workspace (single tenant today);
// 7.2 makes that fail closed.

import { AsyncLocalStorage } from 'node:async_hooks';
import { registerWorkspaceResolver } from './shifts';
import { registerSocketWorkspaceResolver } from './socket';

/**
 * The single workspace that exists today. Same value as DEFAULT_WORKSPACE_ID in
 * lib/workforce-jobs.ts; duplicated here (not imported) because workforce-jobs
 * imports settings, which imports this module, and that would be a cycle.
 */
export const DEFAULT_WORKSPACE_ID = '00000000-0000-0000-0000-000000000001';

// `workspaceId` is null while a request has started (tenantRoute) but has not
// authenticated yet; requireAuth / device auth then fill it in with
// bindWorkspace(). A store is a mutable holder on purpose: on Node 24,
// AsyncLocalStorage.enterWith() inside an awaited helper (requireAuth) does not
// reach the route handler after the await, but a mutation of the holder that
// the handler's own context already carries does (tested 2026-12-03).
type TenantStore = { workspaceId: string | null; source: 'job' | 'request' };

const storage = new AsyncLocalStorage<TenantStore>();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The workspace of the running request/job, or the default workspace when none is set. */
export function currentWorkspaceId(): string {
  return storage.getStore()?.workspaceId || DEFAULT_WORKSPACE_ID;
}

/** Run `fn` (and everything it awaits) as `workspaceId`. */
export function runWithWorkspace<T>(workspaceId: string, fn: () => T): T {
  if (!workspaceId || !UUID_RE.test(workspaceId)) throw new Error('runWithWorkspace needs a workspace id');
  return storage.run({ workspaceId, source: 'job' }, fn);
}

/**
 * Wrap a route handler so the request gets its own (still unbound) tenant
 * holder. requireAuth / getDevicePrincipal bind it from the verified token or
 * device row, never from a header or the body. If a holder already exists
 * (one handler calling another, or a job), it is reused.
 */
export function tenantRoute<H extends (...args: any[]) => any>(handler: H): H {
  const wrapped = function (this: unknown, ...args: any[]) {
    if (storage.getStore()) return handler.apply(this, args);
    const store: TenantStore = { workspaceId: null, source: 'request' };
    const out = storage.run(store, () => handler.apply(this, args));
    const meter = (globalThis as any)[METER_KEY] as RequestMeter | undefined;
    if (!meter) return out;
    // Usage metering (lib/usage-meter.ts): count the response once the request
    // is bound to a workspace. Never changes or delays what the handler returns.
    return Promise.resolve(out).then((res) => {
      try { if (store.workspaceId) meter(store.workspaceId, args[0], res); } catch { /* metering is best effort */ }
      return res;
    });
  };
  return wrapped as unknown as H;
}

type RequestMeter = (workspaceId: string, req: unknown, res: unknown) => void;
// Process-wide, not a module variable: Next.js bundles instrumentation.ts and
// each route separately, so every bundle has its own copy of this module.
const METER_KEY = Symbol.for('hourkeepr.requestMeter');

/** lib/usage-meter.ts registers itself here at startup (instrumentation.ts), so this file never imports lib/db. */
export function registerRequestMeter(fn: RequestMeter) { (globalThis as any)[METER_KEY] = fn; }

/**
 * Bind the running request to a workspace (called by auth after verifying the
 * caller). A request can only ever belong to one workspace: binding it to a
 * second, different one throws. Outside tenantRoute (no holder) this is a no-op
 * and the default workspace applies, as before Phase 7.1.
 */
export function bindWorkspace(workspaceId: string): void {
  const store = storage.getStore();
  if (!store) return;
  if (!UUID_RE.test(workspaceId)) throw new Error('bindWorkspace: invalid workspace id');
  if (store.workspaceId && store.workspaceId !== workspaceId) {
    throw new Error('Tenant mismatch: this request is already bound to another workspace');
  }
  store.workspaceId = workspaceId;
}

/**
 * The workspace this request/job is bound to, or null when nothing is bound
 * (not signed in yet, platform console, cross-workspace job loops). Unlike
 * currentWorkspaceId() there is no default-workspace fallback: lib/db.ts uses
 * it to decide whether a query runs under row-level security (Phase 7.2).
 */
export function boundWorkspaceId(): string | null {
  return storage.getStore()?.workspaceId || null;
}

/**
 * Dev-only: true when a tenant context is set. Use it in development guards
 * (e.g. warn when a tenant query runs without a context). Do not branch
 * production behaviour on it.
 */
export function hasTenantContext(): boolean {
  return Boolean(storage.getStore()?.workspaceId);
}

// lib/shifts.ts can't import this module (it also runs in the browser), so it
// asks us for the workspace through a registered resolver.
registerWorkspaceResolver(currentWorkspaceId);
// lib/socket.ts (also browser-safe) emits into the caller's workspace rooms.
registerSocketWorkspaceResolver(currentWorkspaceId);
