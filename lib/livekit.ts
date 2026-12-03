import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';
import { DEFAULT_WORKSPACE_ID, tokenWorkspace, type TokenPayload } from './auth';

// Workspace an employee belongs to, for live-view authorization.
// Phase 7.1: read profiles.workspace_id (via tenant context) instead of
// assuming the single default workspace.
export function liveEmployeeWorkspace(_employeeId: string): string {
  return DEFAULT_WORKSPACE_ID;
}

// True when the requester's session token is in the same workspace as the
// employee whose live room is being requested. Always true while there is one
// workspace; the routes answer 404 when it is false so ids don't leak.
// Phase 7.1: also fold the workspace into getLiveKitRoomName.
export function canAccessEmployeeLive(requester: Pick<TokenPayload, 'ws'>, employeeId: string): boolean {
  return tokenWorkspace(requester) === liveEmployeeWorkspace(employeeId);
}

const LIVEKIT_TOKEN_TTL = '5m';

function getLiveKitEnv(name: 'LIVEKIT_URL' | 'LIVEKIT_API_KEY' | 'LIVEKIT_API_SECRET') {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is not configured`);
  }
  return value;
}

export function getLiveKitUrl() {
  return getLiveKitEnv('LIVEKIT_URL');
}

export function getLiveKitRoomName(employeeId: string, sessionId: string) {
  return `employee-${employeeId}-${sessionId}`;
}

export function getLiveKitRoomService() {
  return new RoomServiceClient(
    getLiveKitUrl(),
    getLiveKitEnv('LIVEKIT_API_KEY'),
    getLiveKitEnv('LIVEKIT_API_SECRET'),
  );
}

export async function ensureLiveKitRoom(roomName: string) {
  const roomService = getLiveKitRoomService();
  const existingRooms = await roomService.listRooms([roomName]);

  if (existingRooms.length > 0) {
    return existingRooms[0];
  }

  return roomService.createRoom({
    name: roomName,
    emptyTimeout: 60,
    departureTimeout: 120,
  });
}

export async function createLiveKitToken(options: {
  identity: string;
  roomName: string;
  canPublish: boolean;
  canSubscribe: boolean;
  metadata?: string;
  name?: string;
}) {
  const token = new AccessToken(
    getLiveKitEnv('LIVEKIT_API_KEY'),
    getLiveKitEnv('LIVEKIT_API_SECRET'),
    {
      identity: options.identity,
      ttl: LIVEKIT_TOKEN_TTL,
      metadata: options.metadata,
      name: options.name,
    },
  );

  token.addGrant({
    room: options.roomName,
    roomJoin: true,
    canPublish: options.canPublish,
    canSubscribe: options.canSubscribe,
    canPublishData: false,
  });

  return {
    token: await token.toJwt(),
    livekitUrl: getLiveKitUrl(),
    roomName: options.roomName,
    expiresIn: LIVEKIT_TOKEN_TTL,
  };
}
