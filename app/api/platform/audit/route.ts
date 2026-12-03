import { NextRequest } from 'next/server';
import { pq } from '@/lib/platform/db';
import { pOk, requireStaff } from '@/lib/platform/auth';

export const dynamic = 'force-dynamic';

// Platform audit (prototype pPAudit). Newest first, keyset-paged with ?before=<id>.
// ?q= searches the event text and who did it.

export async function GET(req: NextRequest) {
  const staff = await requireStaff(req);
  if (!('id' in staff)) return staff;
  const sp = req.nextUrl.searchParams;
  const q = String(sp.get('q') || '').trim().slice(0, 100);
  const before = Number(sp.get('before') || 0);
  const limit = Math.min(500, Math.max(1, Number(sp.get('limit') || 100)));
  const rows = await pq(
    `SELECT id::text, at, actor_label, action, workspace_id, workspace_name, target_type, target_id, details, host(ip) AS ip
       FROM platform_audit
      WHERE ($1 = '' OR action ILIKE '%' || $1 || '%' OR actor_label ILIKE '%' || $1 || '%' OR workspace_name ILIKE '%' || $1 || '%')
        AND ($2::bigint = 0 OR id < $2::bigint)
      ORDER BY id DESC LIMIT $3`,
    [q.replace(/[\\%_]/g, (c) => `\\${c}`), Number.isFinite(before) ? before : 0, limit + 1]);
  const more = rows.length > limit;
  return pOk({ events: rows.slice(0, limit), more });
}
