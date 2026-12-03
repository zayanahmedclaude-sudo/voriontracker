// Room names and authorization rules for the Socket.IO relay.
//
// Pure functions only (no io, no network), so they can be unit tested. The
// relay (server/socket-server.js) asks this module which rooms a socket joins,
// which rooms an emit targets, and whether a direct reply to a socket id is
// allowed.
//
// Phase 7.0: every room is scoped to a workspace: `ws:{ws}:admins`,
// `ws:{ws}:employees` and `ws:{ws}:employee:{id}`. While old and new deploys
// overlap, sockets in the DEFAULT workspace also join the legacy global rooms
// (`admins`, `employees`, `employee:{id}`) and default-workspace emits also
// reach them, so an old relay instance behind the Redis adapter keeps working.
// A non-default workspace never touches a legacy room. Set LEGACY_ROOMS to
// false (or delete it) once every relay and web instance runs this code.

'use strict';

// Keep in sync with DEFAULT_WORKSPACE_ID in lib/auth.ts (and
// lib/tenant-context.ts once it exists).
const DEFAULT_WORKSPACE_ID = '00000000-0000-0000-0000-000000000001';

// Transition switch (Phase 7.0 -> remove in 7.1 once all deploys are on rooms v2).
const LEGACY_ROOMS = true;

// Workspace ids are UUIDs today; allow a conservative slug so a value can never
// smuggle a ':' and address another room shape.
const WORKSPACE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

const ADMIN_ROLES = ['super_admin', 'superadmin', 'admin', 'qa_manager', 'team_lead', 'qa_lead'];

function normalizeRole(role) {
  return String(role || 'unknown').toLowerCase();
}

function isAdminRole(role) {
  return ADMIN_ROLES.includes(normalizeRole(role));
}

function canRequestStreams(role) {
  return ADMIN_ROLES.includes(normalizeRole(role));
}

function cleanIdentifier(value) {
  return String(value || '').trim();
}

/**
 * Normalizes a workspace id. Missing/empty -> default workspace. Malformed ->
 * null (callers must refuse).
 */
function normalizeWorkspaceId(value) {
  if (value === undefined || value === null) return DEFAULT_WORKSPACE_ID;
  const text = String(value).trim();
  if (!text) return DEFAULT_WORKSPACE_ID;
  return WORKSPACE_ID_PATTERN.test(text) ? text : null;
}

/** Workspace of a verified JWT payload (`ws` claim; missing -> default). */
function tokenWorkspace(payload) {
  return normalizeWorkspaceId(payload ? payload.ws : undefined);
}

function isDefaultWorkspace(ws) {
  return ws === DEFAULT_WORKSPACE_ID;
}

function adminsRoom(ws) {
  return `ws:${ws}:admins`;
}

function employeesRoom(ws) {
  return `ws:${ws}:employees`;
}

function employeeRoom(ws, employeeId) {
  return `ws:${ws}:employee:${employeeId}`;
}

function useLegacy(ws) {
  return LEGACY_ROOMS && isDefaultWorkspace(ws);
}

/** Rooms a registered socket joins. */
function roomsForSocket({ ws, role, employeeId }) {
  const rooms = [];
  const legacy = useLegacy(ws);
  if (isAdminRole(role)) {
    rooms.push(adminsRoom(ws));
    if (legacy) rooms.push('admins');
  }
  const id = cleanIdentifier(employeeId);
  if (normalizeRole(role) === 'employee' && id) {
    rooms.push(employeeRoom(ws, id), employeesRoom(ws));
    if (legacy) rooms.push(`employee:${id}`, 'employees');
  }
  return rooms;
}

/** Targets for "all admins of ws". */
function adminTargets(ws) {
  return useLegacy(ws) ? [adminsRoom(ws), 'admins'] : [adminsRoom(ws)];
}

/** Targets for "all employees of ws". */
function employeesTargets(ws) {
  return useLegacy(ws) ? [employeesRoom(ws), 'employees'] : [employeesRoom(ws)];
}

/**
 * Targets for one employee of ws. Signalling always passes the SENDER's
 * workspace here, so a socket can only reach employees of its own workspace.
 */
function employeeTargets(ws, employeeId) {
  const id = cleanIdentifier(employeeId);
  if (!id) return [];
  return useLegacy(ws) ? [employeeRoom(ws, id), `employee:${id}`] : [employeeRoom(ws, id)];
}

/**
 * Resolves the rooms for an HTTP /emit request body.
 * Returns { ws, rooms, defaulted } or throws on a bad request.
 * - workspaceId missing -> default workspace (defaulted: true; caller warns once).
 * - Never returns a room of another workspace and never a global broadcast:
 *   with no target flags the event goes to the workspace's admins + employees.
 */
function resolveEmitTargets(body) {
  const { event, workspaceId, toEmployeeId, toAdmins, toEmployees } = body || {};
  const defaulted = workspaceId === undefined || workspaceId === null || String(workspaceId).trim() === '';
  const ws = normalizeWorkspaceId(workspaceId);
  if (!ws) throw new Error('Invalid workspaceId');

  const targetEmployeeId = cleanIdentifier(toEmployeeId);
  // Alerts must never use the generic broadcast path. A missing recipient is
  // a delivery error, not an instruction to notify every connected client.
  if (event === 'new-alert' && !targetEmployeeId) {
    throw new Error('new-alert requires a target employee');
  }

  const rooms = [];
  if (targetEmployeeId) rooms.push(...employeeTargets(ws, targetEmployeeId));
  if (toAdmins) rooms.push(...adminTargets(ws));
  if (toEmployees) rooms.push(...employeesTargets(ws));
  if (!targetEmployeeId && !toAdmins && !toEmployees) {
    rooms.push(...adminTargets(ws), ...employeesTargets(ws));
  }
  return { ws, rooms: Array.from(new Set(rooms)), defaulted };
}

/**
 * Whether a socket in `senderWs` may send a direct (socket-id addressed)
 * message to a target socket whose `data` is `targetData`. Sockets registered
 * by an older relay have no workspaceId and count as the default workspace.
 */
function canDirectReply(senderWs, targetData, { requireAdmin = false } = {}) {
  if (!senderWs || !targetData || !targetData.authenticated) return false;
  const targetWs = normalizeWorkspaceId(targetData.workspaceId);
  if (!targetWs || targetWs !== senderWs) return false;
  if (requireAdmin && !canRequestStreams(targetData.role)) return false;
  return true;
}

module.exports = {
  DEFAULT_WORKSPACE_ID,
  LEGACY_ROOMS,
  normalizeRole,
  isAdminRole,
  canRequestStreams,
  cleanIdentifier,
  normalizeWorkspaceId,
  tokenWorkspace,
  isDefaultWorkspace,
  adminsRoom,
  employeesRoom,
  employeeRoom,
  roomsForSocket,
  adminTargets,
  employeesTargets,
  employeeTargets,
  resolveEmitTargets,
  canDirectReply,
};
