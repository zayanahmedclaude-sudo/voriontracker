require('dotenv').config({ path: '.env.local' });
require('dotenv').config();

const crypto = require('crypto');
const http = require('http');
const jwt = require('jsonwebtoken');
const { Server } = require('socket.io');
const {
  normalizeRole,
  isAdminRole,
  canRequestStreams,
  cleanIdentifier,
  tokenWorkspace,
  roomsForSocket,
  adminTargets,
  employeeTargets,
  resolveEmitTargets,
  canDirectReply,
} = require('./socket-rooms');

// Managed hosts (Railway, Render, Fly, etc.) provide PORT. Keep the explicit
// local override for development while making the public relay deployable.
const PORT = process.env.PORT || process.env.SOCKET_SERVER_PORT || 4000;
const JWT_SECRET = process.env.JWT_SECRET;
const SOCKET_SERVER_SECRET = process.env.SOCKET_SERVER_SECRET || JWT_SECRET || '';
const allowedOrigins = (process.env.SOCKET_CLIENT_ORIGIN || '')
  .split(',')
  .map((item) => item.trim())
  .filter(Boolean);

const allowedServerEvents = new Set([
  'employee-status',
  'employee-work-started',
  'employee-break-started',
  'employee-break-ended',
  'employee-checked-out',
  'employee-activity-updated',
  'employee-logged-out',
  'heartbeat',
  'live-view-request',
  'live-view-stop',
  'new-alert',
  'new-screenshot',
  'screenshot-deleted',
  'security-event',
  'policy-updated',
]);

function verifySocketToken(token) {
  if (!token || !JWT_SECRET) return null;
  try {
    return jwt.verify(token, JWT_SECRET);
  } catch (error) {
    console.warn('Socket auth failed:', error.message);
    return null;
  }
}

function getSocketToken(socket, payload) {
  const candidate = payload?.token
    || socket.handshake.auth?.token
    || socket.handshake.headers?.authorization?.replace(/^Bearer\s+/i, '');
  return typeof candidate === 'string' ? candidate.trim() : '';
}

function timingSafeMatch(left, right) {
  const a = Buffer.from(String(left || ''));
  const b = Buffer.from(String(right || ''));
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function allowCorsOrigin(origin, callback) {
  if (!origin) return callback(null, true);
  if (allowedOrigins.length > 0) {
    return callback(null, allowedOrigins.includes(origin));
  }
  const isLocalOrigin = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
  return callback(null, isLocalOrigin);
}

function rejectSocket(socket, reason) {
  socket.emit('error', { message: reason });
  socket.disconnect(true);
}

function requireRegistered(socket) {
  return Boolean(socket.data?.authenticated && socket.data?.userId && socket.data?.role && socket.data?.workspaceId);
}

function requireEmployeeSocket(socket) {
  return requireRegistered(socket) && socket.data.role === 'employee' && socket.data.employeeId;
}

function requireAdminSocket(socket) {
  return requireRegistered(socket) && canRequestStreams(socket.data.role);
}

let warnedMissingEmitWorkspace = false;
function warnMissingEmitWorkspaceOnce() {
  if (warnedMissingEmitWorkspace) return;
  warnedMissingEmitWorkspace = true;
  console.warn('[socket-server] /emit called without workspaceId; using the default workspace. Update the web app to send workspaceId.');
}

const server = http.createServer((req, res) => {
  // Liveness probe for the API Health page and Prometheus blackbox checks.
  // Reports 503 when Redis is configured but not connected.
  if (req.method === 'GET' && req.url === '/health') {
    const redisOk = !redisState.configured || redisState.ready;
    res.writeHead(redisOk ? 200 : 503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: redisOk, clients: io.engine.clientsCount, redis: redisState.configured ? (redisState.ready ? 'connected' : 'disconnected') : 'not_configured' }));
    return;
  }

  if (req.method === 'POST' && req.url === '/emit') {
    const providedSecret = req.headers['x-socket-secret'];
    if (!SOCKET_SERVER_SECRET || !timingSafeMatch(providedSecret, SOCKET_SERVER_SECRET)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
      return;
    }

    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      try {
        const parsed = JSON.parse(body || '{}');
        const { event, payload } = parsed;
        if (event && allowedServerEvents.has(event)) {
          // Rooms are always inside one workspace (missing workspaceId ->
          // default workspace). There is no global broadcast any more; see
          // resolveEmitTargets in server/socket-rooms.js.
          const { rooms, defaulted } = resolveEmitTargets(parsed);
          if (defaulted) warnMissingEmitWorkspaceOnce();
          if (rooms.length > 0) {
            // io.to([...]) delivers once per socket even if it is in several rooms.
            io.to(rooms).emit(event, payload);
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } catch (error) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: error.message }));
      }
    });
    return;
  }

  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('Socket.IO server is running');
});

const io = new Server(server, {
  cors: {
    origin: allowCorsOrigin,
    methods: ['GET', 'POST'],
  },
});

// Keyed by `${workspaceId}:${employeeId}`.
const employeeSocketMap = new Map();

function employeeSocketKey(socket) {
  return `${socket.data.workspaceId}:${socket.data.employeeId}`;
}

// Direct (socket-id addressed) messages are only delivered when the target
// socket is registered in the sender's workspace. fetchSockets() also sees
// sockets on other relay instances when the Redis adapter is on.
async function emitToSocketInWorkspace(sender, targetSocketId, event, payload, options = {}) {
  const id = cleanIdentifier(targetSocketId);
  if (!id) return;
  let targets = [];
  try {
    targets = await io.in(id).fetchSockets();
  } catch (error) {
    console.warn('[socket-server] direct emit lookup failed:', error.message);
    return;
  }
  const target = targets.find((candidate) => candidate.id === id);
  if (!target || !canDirectReply(sender.data.workspaceId, target.data, options)) {
    console.warn('[socket-server] direct emit refused', { event, from: sender.id, to: id });
    return;
  }
  io.to(id).emit(event, payload);
}

// Optional Redis adapter (REDIS_URL): lets several socket server instances
// share rooms and broadcasts. Without it the server runs standalone.
const redisState = { configured: Boolean(process.env.REDIS_URL), ready: false };
if (redisState.configured) {
  try {
    const { createClient } = require('redis');
    const { createAdapter } = require('@socket.io/redis-adapter');
    const pubClient = createClient({ url: process.env.REDIS_URL });
    const subClient = pubClient.duplicate();
    for (const client of [pubClient, subClient]) {
      client.on('error', (error) => console.error('Redis error:', error.message));
      client.on('ready', () => { redisState.ready = pubClient.isReady && subClient.isReady; });
      client.on('end', () => { redisState.ready = false; });
      client.on('reconnecting', () => { redisState.ready = false; });
    }
    Promise.all([pubClient.connect(), subClient.connect()])
      .then(() => {
        io.adapter(createAdapter(pubClient, subClient));
        redisState.ready = true;
        console.log('Socket.IO Redis adapter connected');
      })
      .catch((error) => console.error('Redis connection failed; running without the adapter:', error.message));
  } catch (error) {
    console.error('REDIS_URL is set but the redis packages are missing:', error.message);
  }
}

io.on('connection', (socket) => {
  console.log('Socket connected:', socket.id, socket.handshake.query.role || 'unknown');

  socket.on('register', (payload = {}) => {
    const verified = verifySocketToken(getSocketToken(socket, payload));
    if (!verified) return rejectSocket(socket, 'Unauthorized');

    const role = normalizeRole(verified.role);
    const workspaceId = tokenWorkspace(verified);
    if (!workspaceId) return rejectSocket(socket, 'Unauthorized');
    const requestedEmployeeId = cleanIdentifier(payload.employeeId || socket.handshake.query.employeeId);
    const userId = cleanIdentifier(verified.sub);
    const employeeId = role === 'employee' ? userId : (requestedEmployeeId || userId);

    if (!userId) return rejectSocket(socket, 'Unauthorized');
    if (role === 'employee' && requestedEmployeeId && requestedEmployeeId !== userId) {
      return rejectSocket(socket, 'Forbidden');
    }

    socket.data.authenticated = true;
    socket.data.role = role;
    socket.data.userId = userId;
    socket.data.employeeId = employeeId || null;
    socket.data.teamId = verified.teamId || null;
    socket.data.workspaceId = workspaceId;

    console.log('[socket-server] register received', {
      employeeId: socket.data.employeeId,
      role: socket.data.role,
      workspaceId,
      socketId: socket.id,
    });

    // Workspace rooms, plus the legacy global rooms for the default workspace
    // during the Phase 7.0 transition (see server/socket-rooms.js).
    const rooms = roomsForSocket({ ws: workspaceId, role: socket.data.role, employeeId: socket.data.employeeId });
    if (rooms.length > 0) socket.join(rooms);

    if (socket.data.role === 'employee' && socket.data.employeeId) {
      const existingSocketId = employeeSocketMap.get(employeeSocketKey(socket));
      if (existingSocketId && existingSocketId !== socket.id) {
        const oldSocket = io.sockets.sockets.get(existingSocketId);
        if (oldSocket) {
          console.log(`[dedupe] Disconnecting stale socket ${existingSocketId} for employeeId ${socket.data.employeeId}`);
          oldSocket.disconnect(true);
        }
      }
      employeeSocketMap.set(employeeSocketKey(socket), socket.id);
      console.log('[socket-server] Socket joined rooms:', rooms);
    }
  });

  socket.on('disconnect', (reason) => {
    console.log('Socket disconnected:', socket.id, reason);
    for (const [empId, sockId] of employeeSocketMap.entries()) {
      if (sockId === socket.id) employeeSocketMap.delete(empId);
    }
  });

  socket.on('employee-status', (payload) => {
    if (!requireEmployeeSocket(socket)) return;
    const targetEmployeeId = cleanIdentifier(payload?.employeeId || socket.data.employeeId);
    const ws = socket.data.workspaceId;
    if (targetEmployeeId && targetEmployeeId === socket.data.employeeId) {
      io.to(employeeTargets(ws, targetEmployeeId)).emit('employee-status', payload);
    }
    io.to(adminTargets(ws)).emit('employee-status', payload);
  });

  socket.on('heartbeat', (payload) => {
    if (!requireEmployeeSocket(socket)) return;
    io.to(adminTargets(socket.data.workspaceId)).emit('heartbeat', payload);
  });

  socket.on('new-alert', (payload) => {
    if (!requireAdminSocket(socket)) return;
    const targetEmployeeId = cleanIdentifier(payload?.employee_id || payload?.employeeId);
    if (!targetEmployeeId) return;
    io.to(employeeTargets(socket.data.workspaceId, targetEmployeeId)).emit('new-alert', payload);
  });

  socket.on('security-event', (payload) => {
    if (!requireEmployeeSocket(socket)) return;
    io.to(adminTargets(socket.data.workspaceId)).emit('security-event', payload);
  });

  socket.on('new-screenshot', (payload) => {
    if (!requireEmployeeSocket(socket)) return;
    const targetEmployeeId = cleanIdentifier(payload?.employeeId || payload?.userId || socket.data.employeeId);
    const ws = socket.data.workspaceId;
    if (targetEmployeeId && targetEmployeeId === socket.data.employeeId) {
      io.to(employeeTargets(ws, targetEmployeeId)).emit('new-screenshot', payload);
    }
    io.to(adminTargets(ws)).emit('new-screenshot', payload);
  });

  socket.on('stream-request', ({ employeeId, adminId }) => {
    if (!requireAdminSocket(socket) || !employeeId) return;
    console.log('[socket-server] stream-request received', {
      employeeId,
      adminId: socket.id,
      requester: socket.data.userId,
    });
    // Only an employee of the sender's own workspace can be addressed.
    const rooms = employeeTargets(socket.data.workspaceId, employeeId);
    if (rooms.length) io.to(rooms).emit('stream-request', { employeeId, adminId: socket.id });
  });

  socket.on('stream-offer', ({ employeeId, adminId, sdp }) => {
    if (!requireEmployeeSocket(socket) || !employeeId || !adminId) return;
    if (cleanIdentifier(employeeId) !== socket.data.employeeId) return;
    emitToSocketInWorkspace(socket, adminId, 'stream-offer', { employeeId, sdp }, { requireAdmin: true });
  });

  socket.on('stream-answer', ({ employeeId, adminId, sdp }) => {
    if (!requireAdminSocket(socket) || !employeeId || !adminId) return;
    const rooms = employeeTargets(socket.data.workspaceId, employeeId);
    if (rooms.length) io.to(rooms).emit('stream-answer', { employeeId, adminId: socket.id, sdp });
  });

  socket.on('ice-candidate', ({ employeeId, adminId, candidate, from }) => {
    if (from === 'admin' && requireAdminSocket(socket) && employeeId) {
      const rooms = employeeTargets(socket.data.workspaceId, employeeId);
      if (!rooms.length) return;
      io.to(rooms).emit('ice-candidate', {
        employeeId,
        adminId: socket.id,
        candidate,
        from: 'admin',
      });
    } else if (from === 'agent' && requireEmployeeSocket(socket) && adminId) {
      emitToSocketInWorkspace(socket, adminId, 'ice-candidate', {
        employeeId: socket.data.employeeId,
        candidate,
        from: 'agent',
      }, { requireAdmin: true });
    }
  });

  socket.on('stop-stream', ({ employeeId, adminId }) => {
    if (!requireAdminSocket(socket) || !employeeId) return;
    const rooms = employeeTargets(socket.data.workspaceId, employeeId);
    if (rooms.length) io.to(rooms).emit('stop-stream', { employeeId, adminId: socket.id });
    if (adminId) {
      emitToSocketInWorkspace(socket, adminId, 'stop-stream', { employeeId });
    }
  });
});

server.listen(PORT, () => {
  console.log(`Socket.IO server listening on port ${PORT}`);
});
