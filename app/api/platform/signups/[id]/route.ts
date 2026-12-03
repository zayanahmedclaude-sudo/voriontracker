import { NextRequest } from 'next/server';
import { pq } from '@/lib/platform/db';
import { pErr, pOk, platformAudit, requireStaff } from '@/lib/platform/auth';

export const dynamic = 'force-dynamic';

// A signup waiting for approval. POST { action: 'decline', note? }.
// Approving creates a workspace, so it arrives with the signup flow (7.5),
// after each company's data is kept separate (7.1–7.2).

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const staff = await requireStaff(req, 'view_tenants');
  if (!('id' in staff)) return staff;
  const { id } = await ctx.params;
  if (!UUID.test(id)) return pErr('Signup not found', 404);
  let body: any;
  try { body = await req.json(); } catch { return pErr('Invalid request'); }
  if (body?.action === 'approve') return pErr('Approving signups arrives with the signup flow (step 7.5)');
  if (body?.action !== 'decline') return pErr('Unknown action');
  const note = String(body.note || '').trim().slice(0, 300) || null;
  const [r] = await pq<{ company_name: string }>(
    `UPDATE signup_requests SET status = 'declined', decided_by = $2, decided_at = now(), decision_note = $3
      WHERE id = $1 AND status = 'pending' RETURNING company_name`, [id, staff.id, note]);
  if (!r) return pErr('That signup was already decided', 409);
  await platformAudit(req, { actor: staff, action: `Signup declined: ${r.company_name}`, targetType: 'signup', targetId: id, details: note ? { note } : {} });
  return pOk({ ok: true });
}
