import { NextRequest } from 'next/server';
import { sql, wsId } from '@/lib/db';
import { requireAuth, err, ok } from '@/lib/api';
import { getLiveKitRoomName, getLiveKitRoomService } from '@/lib/livekit';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

export const POST = tenantRoute(async function POST(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;

  const { sessionId } = await req.json();
  if (!sessionId) return err('sessionId is required', 400);

  const [attendance] = await sql`
    SELECT id, employee_id
    FROM attendance
    WHERE id = ${sessionId}
      AND workspace_id = ${wsId()}
      AND employee_id = ${user.sub}
    LIMIT 1
  `;

  if (!attendance) {
    return ok({ ok: true, alreadyStopped: true });
  }

  try {
    const roomName = getLiveKitRoomName(attendance.employee_id, attendance.id);
    await getLiveKitRoomService().deleteRoom(roomName).catch(() => undefined);
    return ok({ ok: true, roomName });
  } catch (error: any) {
    console.error('[live/stop] failed', error?.stack || error);
    return err(error?.message || 'Failed to stop live room', 500);
  }
});
