import { NextRequest } from 'next/server';
import { err, ok, requireAuth } from '@/lib/api';
import { queryRows, wsId } from '@/lib/db';
import { isMissingSchema } from '@/lib/access';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// The signed-in person's display choices (any role).
//   PATCH { timeDisplay: 'my' | 'workspace' | 'shift' }

export const PATCH = tenantRoute(async function PATCH(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  const body = await req.json().catch(() => ({}));
  const v = body?.timeDisplay;
  if (!['my', 'workspace', 'shift'].includes(v)) return err('Choose my time, workspace time or shift time', 400);
  try {
    await queryRows(`UPDATE public.profiles SET time_display = $2 WHERE id = $1 AND workspace_id = $3`, [user.sub, v, wsId()]);
    return ok({ timeDisplay: v });
  } catch (e) {
    if (isMissingSchema(e)) return err('Run migrations/20261206_shift_timezones.sql on the database first.', 503);
    return err('Couldn’t save', 500);
  }
});
