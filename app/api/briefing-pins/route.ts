import { NextRequest } from 'next/server';
import { err, ok, requireAuth } from '@/lib/api';
import { sql } from '@/lib/db';
import { isMissingSchema } from '@/lib/access';
import { canDo } from '@/lib/workforce';
import { DEFAULT_WORKSPACE_ID } from '@/lib/workforce-jobs';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// Charts pinned to the signed-in person's Briefing (Reports → Pin to Briefing).
// A pin is a snapshot of the chart when it was pinned; pins are only ever
// visible to the person who made them.
//   GET                       { migrated, pins: [{ id, title, chart, position, createdAt }] }   Briefing r
//   POST { title, chart }     pin a chart (max 12)                                              Reports r
//   DELETE ?id=               unpin one of your pins
//   PATCH { order: [ids] }    reorder your pins
// chart = { report, params, unit, rows: [[label, value]...], range }.
// Needs migrations/20261212_insights.sql.

const MAX_PINS = 12;
const MAX_ROWS = 31;
const MIGRATION_NEEDED = 'Needs the Phase 6 database update';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** Keeps only the snapshot fields Home draws, with bounded sizes. */
function cleanChart(raw: any) {
  if (!raw || typeof raw !== 'object') return null;
  const report = str(raw.report, 60);
  const rows = Array.isArray(raw.rows) ? raw.rows.slice(0, MAX_ROWS) : [];
  const clean = rows
    .filter((r: unknown) => Array.isArray(r) && r.length >= 2)
    .map((r: unknown[]) => [String(r[0] ?? '').slice(0, 40), Number(r[1])] as [string, number])
    .filter((r: [string, number]) => Number.isFinite(r[1]));
  if (!report || !clean.length) return null;
  const params: Record<string, string | number | boolean> = {};
  if (raw.params && typeof raw.params === 'object' && !Array.isArray(raw.params)) {
    for (const [k, v] of Object.entries(raw.params).slice(0, 10)) {
      if (['string', 'number', 'boolean'].includes(typeof v)) params[k.slice(0, 40)] = typeof v === 'string' ? v.slice(0, 100) : (v as number | boolean);
    }
  }
  return { report, params, unit: str(raw.unit, 8), rows: clean, range: str(raw.range, 80) };
}

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await canDo(user.sub, user.role, 'dashboard', 'r'))) return err('Your role can’t see the Briefing', 403);
  try {
    const rows = await sql`
      SELECT id, title, chart, position, created_at
      FROM briefing_pins
      WHERE workspace_id = ${DEFAULT_WORKSPACE_ID} AND user_id = ${user.sub}
      ORDER BY position, created_at
      LIMIT ${MAX_PINS}
    `;
    return ok({ migrated: true, pins: (rows || []).map((r: any) => ({ id: r.id, title: r.title, chart: r.chart, position: r.position, createdAt: r.created_at })) });
  } catch (e: any) {
    if (isMissingSchema(e)) return ok({ migrated: false, pins: [] });
    console.error('GET /api/briefing-pins error:', e?.message || e);
    return err('Internal server error', 500);
  }
});

export const POST = tenantRoute(async function POST(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await canDo(user.sub, user.role, 'reports', 'r'))) return err('Your role can’t see reports', 403);
  const body = await req.json().catch(() => null);
  const title = str(body?.title, 200);
  const chart = cleanChart(body?.chart);
  if (!title || !chart) return err('Nothing to pin: the chart has no data', 400);
  try {
    // Cap check and insert in one statement (12 pins per person).
    const rows = await sql`
      INSERT INTO briefing_pins (workspace_id, user_id, title, chart, position)
      SELECT ${DEFAULT_WORKSPACE_ID}, ${user.sub}, ${title}, ${JSON.stringify(chart)}::jsonb,
        COALESCE((SELECT MAX(position) + 1 FROM briefing_pins WHERE workspace_id = ${DEFAULT_WORKSPACE_ID} AND user_id = ${user.sub}), 0)
      WHERE (SELECT COUNT(*) FROM briefing_pins WHERE workspace_id = ${DEFAULT_WORKSPACE_ID} AND user_id = ${user.sub}) < ${MAX_PINS}
      RETURNING id, title, chart, position, created_at
    `;
    const r = rows?.[0];
    if (!r) return err(`You can pin up to ${MAX_PINS} charts. Unpin one on the Briefing first.`, 409);
    return ok({ id: r.id, title: r.title, chart: r.chart, position: r.position, createdAt: r.created_at }, 201);
  } catch (e: any) {
    if (isMissingSchema(e)) return err(MIGRATION_NEEDED, 503);
    console.error('POST /api/briefing-pins error:', e?.message || e);
    return err('Internal server error', 500);
  }
});

export const DELETE = tenantRoute(async function DELETE(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  const id = req.nextUrl.searchParams.get('id') || '';
  if (!UUID.test(id)) return err('Choose a pin', 400);
  try {
    const rows = await sql`
      DELETE FROM briefing_pins
      WHERE id = ${id} AND workspace_id = ${DEFAULT_WORKSPACE_ID} AND user_id = ${user.sub}
      RETURNING id
    `;
    if (!rows?.length) return err('Pin not found', 404);
    return ok({ ok: true });
  } catch (e: any) {
    if (isMissingSchema(e)) return err(MIGRATION_NEEDED, 503);
    console.error('DELETE /api/briefing-pins error:', e?.message || e);
    return err('Internal server error', 500);
  }
});

export const PATCH = tenantRoute(async function PATCH(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  const body = await req.json().catch(() => null);
  const order: string[] = Array.isArray(body?.order) ? body.order.filter((x: unknown) => typeof x === 'string' && UUID.test(x)).slice(0, MAX_PINS) : [];
  if (!order.length) return err('Send the pins in their new order', 400);
  try {
    // Only the caller's own pins move; unknown ids are ignored.
    await Promise.all(order.map((id, position) => sql`
      UPDATE briefing_pins SET position = ${position}
      WHERE id = ${id} AND workspace_id = ${DEFAULT_WORKSPACE_ID} AND user_id = ${user.sub}
    `));
    return ok({ ok: true });
  } catch (e: any) {
    if (isMissingSchema(e)) return err(MIGRATION_NEEDED, 503);
    console.error('PATCH /api/briefing-pins error:', e?.message || e);
    return err('Internal server error', 500);
  }
});
