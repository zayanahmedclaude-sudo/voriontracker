import { NextRequest } from 'next/server';
import { err, ok } from '@/lib/api';
import { queryRows } from '@/lib/db';
import { isMissingSchema } from '@/lib/access';
import { AGENT_TRACKED_ROLES } from '@/lib/roles';
import { COMPLIANCE_MIGRATION_NEEDED } from '@/lib/compliance';
import { DEFAULT_WORKSPACE_ID, complianceUser } from '../_lib';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// Legal holds: stop automatic deletion (retention) and erasure for one person.
//   POST  { employeeId, reason }   place a hold (also on people who have left)
//   PATCH { id }                   release it (the row stays as the record)

export const POST = tenantRoute(async function POST(req: NextRequest) {
  const user = await complianceUser(req, 'u');
  if ('status' in user) return user;
  const body = await req.json().catch(() => ({}));
  const employeeId = String(body?.employeeId ?? '').slice(0, 64);
  const reason = String(body?.reason ?? '').trim().slice(0, 500);
  if (!reason) return err('Add the reason for the hold', 400);
  try {
    const [person] = await queryRows(
      `SELECT id, COALESCE(full_name, email) AS name FROM public.profiles WHERE id::text = $1 AND role = ANY($2::text[])`,
      [employeeId, AGENT_TRACKED_ROLES],
    );
    if (!person) return err('Pick a tracked person', 400);
    const [open] = await queryRows(
      `SELECT id FROM legal_holds WHERE workspace_id = $1 AND employee_id = $2 AND released_at IS NULL LIMIT 1`,
      [DEFAULT_WORKSPACE_ID, person.id],
    );
    if (open) return err(`${person.name} is already on legal hold`, 409);
    const [row] = await queryRows(
      `INSERT INTO legal_holds (workspace_id, employee_id, reason, placed_by) VALUES ($1, $2, $3, $4) RETURNING id::text`,
      [DEFAULT_WORKSPACE_ID, person.id, reason, user.sub],
    );
    return ok({ id: row.id, name: person.name }, 201);
  } catch (e) {
    if (isMissingSchema(e)) return err(COMPLIANCE_MIGRATION_NEEDED, 503);
    console.error('POST /api/compliance/holds error:', (e as any)?.message || e);
    return err('Couldn’t place the hold', 500);
  }
});

export const PATCH = tenantRoute(async function PATCH(req: NextRequest) {
  const user = await complianceUser(req, 'u');
  if ('status' in user) return user;
  const body = await req.json().catch(() => ({}));
  try {
    const rows = await queryRows(
      `UPDATE legal_holds SET released_at = NOW(), released_by = $3
        WHERE workspace_id = $1 AND id::text = $2 AND released_at IS NULL RETURNING id`,
      [DEFAULT_WORKSPACE_ID, String(body?.id ?? ''), user.sub],
    );
    if (!rows.length) return err('That hold was already released', 409);
    return ok({ ok: true });
  } catch (e) {
    if (isMissingSchema(e)) return err(COMPLIANCE_MIGRATION_NEEDED, 503);
    console.error('PATCH /api/compliance/holds error:', (e as any)?.message || e);
    return err('Couldn’t release the hold', 500);
  }
});
