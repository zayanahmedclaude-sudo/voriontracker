import { NextRequest } from 'next/server';
import { pq } from '@/lib/platform/db';
import { pErr, pOk, platformAudit, requireStaff } from '@/lib/platform/auth';

export const dynamic = 'force-dynamic';

// Retract an announcement: DELETE. It stops showing at once; the row stays for history.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function DELETE(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const staff = await requireStaff(req, 'support_sessions');
  if (!('id' in staff)) return staff;
  const { id } = await ctx.params;
  if (!UUID.test(id)) return pErr('Announcement not found', 404);
  const [a] = await pq<{ title: string; audience_type: string; audience_value: string | null }>(
    `UPDATE announcements SET retracted_at = now(), retracted_by = $2 WHERE id = $1 AND retracted_at IS NULL
     RETURNING title, audience_type, audience_value`, [id, staff.id]);
  if (!a) return pErr('Already retracted or not found', 409);
  await platformAudit(req, { actor: staff, action: `Announcement retracted: ${a.title}`,
    workspaceId: a.audience_type === 'tenant' ? a.audience_value : null, targetType: 'announcement', targetId: id });
  return pOk({ ok: true });
}
