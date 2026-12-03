import { NextRequest } from 'next/server';
import { queryRows } from '@/lib/db';
import { apiJson, authenticateApiKey, decodeCursor, encodeCursor, pageSize } from '@/lib/api-keys';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// Public API: GET /api/v1/people?limit=&cursor=&status=active
// Key scope: people. Returns id, name, email, role, team, status, timeZone.
// Never returns password hashes, tokens, two-step fields or pay.

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const auth = await authenticateApiKey(req, 'people');
  if (!auth.ok) return auth.response;
  const sp = req.nextUrl.searchParams;
  const limit = pageSize(sp.get('limit'));
  const after = String(decodeCursor(sp.get('cursor'))?.after ?? '');
  const status = sp.get('status') || '';
  try {
    // Phase 7.1: filter by workspace (profiles has no workspace_id yet; auth.key.workspaceId).
    const rows = await queryRows(
      `SELECT p.id::text, COALESCE(p.full_name, p.email) AS name, p.email, p.role, d.id::text AS team_id, d.name AS team_name,
              COALESCE(p.account_status, 'active') AS status, p.time_zone
         FROM public.profiles p LEFT JOIN departments d ON d.id = p.department_id
        WHERE p.role <> 'client' AND ($1 = '' OR p.id::text > $1) AND ($2 = '' OR COALESCE(p.account_status, 'active') = $2)
        ORDER BY p.id::text
        LIMIT $3`,
      [after, status, limit + 1],
    );
    const page = rows.slice(0, limit);
    return apiJson({
      data: page.map((p: any) => ({
        id: p.id, name: p.name, email: p.email, role: p.role,
        team: p.team_id ? { id: p.team_id, name: p.team_name } : null,
        status: p.status, timeZone: p.time_zone || null,
      })),
      ...(rows.length > limit ? { next: encodeCursor({ after: page[page.length - 1].id }) } : {}),
    }, 200, auth.headers);
  } catch (e) {
    console.error('GET /api/v1/people error:', (e as Error)?.message || e);
    return apiJson({ error: 'Couldn’t load people' }, 500, auth.headers);
  }
});
