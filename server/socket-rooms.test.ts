// Run: npx --yes tsx --tsconfig tsconfig.json --test server/socket-rooms.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const rooms = require('./socket-rooms.js');

const DEFAULT = rooms.DEFAULT_WORKSPACE_ID as string;
const WS_A = DEFAULT;
const WS_B = '22222222-2222-2222-2222-222222222222';
const EMP_A = 'aaaaaaaa-0000-0000-0000-00000000000a';
const EMP_B = 'bbbbbbbb-0000-0000-0000-00000000000b';

// Rooms that belong to workspace A (including the legacy global ones A uses).
function roomsOfA(): Set<string> {
  return new Set([
    ...rooms.roomsForSocket({ ws: WS_A, role: 'admin', employeeId: 'admin-a' }),
    ...rooms.roomsForSocket({ ws: WS_A, role: 'employee', employeeId: EMP_A }),
    ...rooms.roomsForSocket({ ws: WS_A, role: 'employee', employeeId: EMP_B }),
  ]);
}

test('token workspace: missing ws -> default, malformed -> refused', () => {
  assert.equal(rooms.tokenWorkspace({ sub: 'x' }), DEFAULT);
  assert.equal(rooms.tokenWorkspace({ ws: '' }), DEFAULT);
  assert.equal(rooms.tokenWorkspace(null), DEFAULT);
  assert.equal(rooms.tokenWorkspace({ ws: WS_B }), WS_B);
  assert.equal(rooms.tokenWorkspace({ ws: 'x:admins' }), null);
  assert.equal(rooms.tokenWorkspace({ ws: 'a b' }), null);
});

test('default workspace joins new rooms and the legacy rooms', () => {
  assert.deepEqual(
    rooms.roomsForSocket({ ws: DEFAULT, role: 'admin', employeeId: 'u1' }).sort(),
    [`ws:${DEFAULT}:admins`, 'admins'].sort(),
  );
  assert.deepEqual(
    rooms.roomsForSocket({ ws: DEFAULT, role: 'employee', employeeId: EMP_A }).sort(),
    [`ws:${DEFAULT}:employee:${EMP_A}`, `ws:${DEFAULT}:employees`, `employee:${EMP_A}`, 'employees'].sort(),
  );
  // Roles that are neither admin nor employee join nothing (unchanged).
  assert.deepEqual(rooms.roomsForSocket({ ws: DEFAULT, role: 'hr', employeeId: 'u2' }), []);
});

test('another workspace joins only its own new rooms, never a legacy room', () => {
  const admin = rooms.roomsForSocket({ ws: WS_B, role: 'super_admin', employeeId: 'u3' });
  const employee = rooms.roomsForSocket({ ws: WS_B, role: 'employee', employeeId: EMP_B });
  assert.deepEqual(admin, [`ws:${WS_B}:admins`]);
  assert.deepEqual(employee.sort(), [`ws:${WS_B}:employee:${EMP_B}`, `ws:${WS_B}:employees`].sort());
  for (const room of [...admin, ...employee]) {
    assert.ok(room.startsWith(`ws:${WS_B}:`), `${room} must be scoped to B`);
  }
});

test('signalling: a socket can only target employees of its own workspace', () => {
  // Admin in B asks for EMP_A (an employee of A): the only room addressed is
  // B's room for that id, which A's agent never joins.
  const targets = rooms.employeeTargets(WS_B, EMP_A);
  assert.deepEqual(targets, [`ws:${WS_B}:employee:${EMP_A}`]);
  const a = roomsOfA();
  for (const room of targets) assert.ok(!a.has(room), `${room} must not be one of A's rooms`);

  // Same workspace still works (and reaches the legacy room during transition).
  assert.deepEqual(rooms.employeeTargets(WS_A, EMP_A).sort(), [`ws:${WS_A}:employee:${EMP_A}`, `employee:${EMP_A}`].sort());
  assert.deepEqual(rooms.employeeTargets(WS_A, ''), []);
});

test('signalling: direct replies to a socket id require the same workspace', () => {
  const adminA = { authenticated: true, role: 'admin', workspaceId: WS_A };
  const adminB = { authenticated: true, role: 'admin', workspaceId: WS_B };
  const legacyAdmin = { authenticated: true, role: 'admin' }; // registered by an old relay
  const employeeA = { authenticated: true, role: 'employee', workspaceId: WS_A };

  assert.equal(rooms.canDirectReply(WS_A, adminA, { requireAdmin: true }), true);
  assert.equal(rooms.canDirectReply(WS_B, adminA, { requireAdmin: true }), false);
  assert.equal(rooms.canDirectReply(WS_A, adminB, { requireAdmin: true }), false);
  assert.equal(rooms.canDirectReply(WS_A, legacyAdmin, { requireAdmin: true }), true);
  assert.equal(rooms.canDirectReply(WS_B, legacyAdmin, { requireAdmin: true }), false);
  assert.equal(rooms.canDirectReply(WS_A, employeeA, { requireAdmin: true }), false);
  assert.equal(rooms.canDirectReply(WS_A, employeeA), true);
  assert.equal(rooms.canDirectReply(WS_A, { role: 'admin', workspaceId: WS_A }), false); // not registered
  assert.equal(rooms.canDirectReply(WS_A, undefined), false);
});

test('HTTP emit for workspace B never reaches any of A\'s rooms', () => {
  const a = roomsOfA();
  const bodies = [
    { event: 'new-screenshot', workspaceId: WS_B, toAdmins: true },
    { event: 'heartbeat', workspaceId: WS_B, toAdmins: true, toEmployees: true },
    { event: 'new-alert', workspaceId: WS_B, toEmployeeId: EMP_A },
    { event: 'live-view-request', workspaceId: WS_B, toEmployeeId: EMP_B, toAdmins: true },
    { event: 'policy-updated', workspaceId: WS_B }, // no target flags: workspace-wide, not global
  ];
  for (const body of bodies) {
    const { ws, rooms: targets, defaulted } = rooms.resolveEmitTargets(body);
    assert.equal(ws, WS_B);
    assert.equal(defaulted, false);
    assert.ok(targets.length > 0);
    for (const room of targets) {
      assert.ok(!a.has(room), `${body.event}: ${room} must not be one of A's rooms`);
      assert.ok(room.startsWith(`ws:${WS_B}:`), `${body.event}: ${room} must be scoped to B`);
    }
  }
});

test('HTTP emit without workspaceId uses the default workspace (flagged for a warning)', () => {
  const result = rooms.resolveEmitTargets({ event: 'new-screenshot', toAdmins: true });
  assert.equal(result.ws, DEFAULT);
  assert.equal(result.defaulted, true);
  assert.deepEqual(result.rooms.sort(), [`ws:${DEFAULT}:admins`, 'admins'].sort());

  const toEmployee = rooms.resolveEmitTargets({ event: 'live-view-stop', toEmployeeId: EMP_A, workspaceId: DEFAULT });
  assert.equal(toEmployee.defaulted, false);
  assert.deepEqual(toEmployee.rooms.sort(), [`ws:${DEFAULT}:employee:${EMP_A}`, `employee:${EMP_A}`].sort());
});

test('HTTP emit rejects bad requests', () => {
  assert.throws(() => rooms.resolveEmitTargets({ event: 'new-alert', workspaceId: WS_B }), /target employee/);
  assert.throws(() => rooms.resolveEmitTargets({ event: 'heartbeat', workspaceId: 'b:admins', toAdmins: true }), /workspaceId/);
});

test('lib/auth: signToken adds ws, tokenWorkspace defaults old tokens', async () => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-socket-rooms';
  const auth = await import('../lib/auth');
  assert.equal(auth.DEFAULT_WORKSPACE_ID, DEFAULT);
  const token = auth.signToken({ sub: 'u1', role: 'admin', name: 'A', teamId: null });
  const verified = auth.verifyToken(token);
  assert.equal(verified.ws, DEFAULT);
  assert.equal(rooms.tokenWorkspace(verified), DEFAULT);
  assert.equal(auth.tokenWorkspace({}), DEFAULT);
  assert.equal(auth.tokenWorkspace({ ws: WS_B }), WS_B);
  const explicit = auth.verifyToken(auth.signToken({ sub: 'u2', role: 'admin', name: 'B', teamId: null, ws: WS_B }));
  assert.equal(explicit.ws, WS_B);
});
