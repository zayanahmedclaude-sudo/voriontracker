import { NextRequest } from 'next/server';
import { err, ok, requireAuth } from '@/lib/api';
import { queryRows } from '@/lib/db';
import { isMissingSchema } from '@/lib/access';
import { canDo } from '@/lib/workforce';
import { getSettings } from '@/lib/settings';
import { emitSocketEvent } from '@/lib/socket';
import { DEFAULT_WORKSPACE_ID } from '@/lib/workforce-jobs';
import { DEFAULT_SETTINGS, cleanSettings } from '@/lib/integrity';
import { INTEGRITY_MIGRATION, loadIntegritySettings } from './store';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// Activity integrity (prototype pIntegrity): flags from unusual input
// patterns (jigglers, auto-clickers, scripted input), for a human to review.
//   GET ?status=open|reviewed|all          flags (newest first, 200), KPIs and settings
//   PATCH { id, status: 'cleared'|'confirmed'|'open', note? }   review a flag
//   PATCH { id, action: 'ask', message }   message the person about it (in-app, like Team → Message)
//   PUT { threshold, ignoreCalls, jigglerProcesses }            sensitivity
// Needs Activity integrity r (GET) or u (PATCH, PUT). Every role with the
// right sees every person in the workspace, like the review queue.
// Nothing here changes hours, pay or scores.

const WS = DEFAULT_WORKSPACE_ID;
const MIGRATION_NEEDED = `Run ${INTEGRITY_MIGRATION} on the database first.`;

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await canDo(user.sub, user.role, 'integrity', 'r'))) return err('Your role can’t see activity integrity', 403);
  const status = String(req.nextUrl.searchParams.get('status') || 'open');
  const where = status === 'reviewed' ? `AND f.status <> 'open'` : status === 'all' ? '' : `AND f.status = 'open'`;
  const canReview = await canDo(user.sub, user.role, 'integrity', 'u');
  const empty = { open: 0, clearedThisMonth: 0, confirmedThisMonth: 0, peopleFlagged: 0 };
  try {
    let settings;
    try {
      settings = await loadIntegritySettings();
    } catch (e) {
      if (isMissingSchema(e)) return ok({ migrated: false, can: { u: canReview }, settings: { ...DEFAULT_SETTINGS }, kpis: empty, flags: [] });
      throw e;
    }
    // "This month" follows the workspace time zone.
    const zone = (await getSettings().catch(() => null))?.timezone || 'UTC';
    const [rows, [k]] = await Promise.all([
      queryRows(
        `SELECT f.id::text, f.employee_id::text, COALESCE(p.full_name, p.email) AS name, d.name AS team,
                f.started_at, f.ended_at, f.signals, f.confidence, f.summary, f.evidence, f.status,
                f.reviewed_by::text, COALESCE(r.full_name, r.email) AS reviewer_name, f.reviewed_at, f.review_note
           FROM integrity_flags f
           JOIN public.profiles p ON p.id = f.employee_id
           LEFT JOIN departments d ON d.id = p.department_id
           LEFT JOIN public.profiles r ON r.id = f.reviewed_by
          WHERE f.workspace_id = $1 ${where}
          ORDER BY f.started_at DESC LIMIT 200`,
        [WS],
      ),
      queryRows(
        `WITH m AS (SELECT (date_trunc('month', NOW() AT TIME ZONE $2) AT TIME ZONE $2) AS start)
         SELECT COUNT(*) FILTER (WHERE f.status = 'open')::int AS open,
                COUNT(*) FILTER (WHERE f.status = 'cleared' AND f.reviewed_at >= m.start)::int AS cleared,
                COUNT(*) FILTER (WHERE f.status = 'confirmed' AND f.reviewed_at >= m.start)::int AS confirmed,
                COUNT(DISTINCT f.employee_id) FILTER (WHERE f.started_at >= m.start)::int AS people
           FROM integrity_flags f, m WHERE f.workspace_id = $1`,
        [WS, zone],
      ),
    ]);
    return ok({
      migrated: true,
      can: { u: canReview },
      settings,
      kpis: { open: k?.open || 0, clearedThisMonth: k?.cleared || 0, confirmedThisMonth: k?.confirmed || 0, peopleFlagged: k?.people || 0 },
      flags: rows.map((r: any) => ({
        id: r.id,
        employee: { id: r.employee_id, name: r.name || 'Unknown', team: r.team || null },
        startedAt: r.started_at,
        endedAt: r.ended_at,
        signals: r.signals || [],
        confidence: r.confidence,
        summary: r.summary,
        evidence: r.evidence || {},
        status: r.status,
        reviewedBy: r.reviewed_by ? { id: r.reviewed_by, name: r.reviewer_name || 'Unknown' } : null,
        reviewedAt: r.reviewed_at,
        reviewNote: r.review_note,
      })),
    });
  } catch (e: any) {
    console.error('GET /api/integrity error:', e?.message || e);
    return err('Couldn’t load integrity flags', 500);
  }
});

export const PATCH = tenantRoute(async function PATCH(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await canDo(user.sub, user.role, 'integrity', 'u'))) return err('Your role can’t review integrity flags', 403);
  const body = await req.json().catch(() => ({}));
  const id = String(body?.id ?? '');
  if (!/^[0-9a-f-]{36}$/i.test(id)) return err('Flag not found', 404);
  try {
    if (body?.action === 'ask') return await ask(user, id, String(body?.message ?? '').trim().slice(0, 2000));
    const status = String(body?.status ?? '');
    if (!['cleared', 'confirmed', 'open'].includes(status)) return err('Status must be cleared, confirmed or open', 400);
    const note = String(body?.note ?? '').trim().slice(0, 1000) || null;
    const rows = await queryRows(
      `UPDATE integrity_flags
          SET status = $2,
              reviewed_by = CASE WHEN $2 = 'open' THEN NULL ELSE $3::uuid END,
              reviewed_at = CASE WHEN $2 = 'open' THEN NULL ELSE NOW() END,
              review_note = CASE WHEN $2 = 'open' THEN NULL ELSE $4 END,
              updated_at = NOW()
        WHERE id = $1::uuid AND workspace_id = $5
        RETURNING id::text, reviewed_at`,
      [id, status, user.sub, note, WS],
    );
    if (!rows.length) return err('Flag not found', 404);
    return ok({ ok: true, id, status, reviewedAt: rows[0].reviewed_at });
  } catch (e: any) {
    if (isMissingSchema(e)) return err(MIGRATION_NEEDED, 503);
    console.error('PATCH /api/integrity error:', e?.message || e);
    return err('Couldn’t update the flag', 500);
  }
});

/** In-app message to the flagged person (the alerts table, read by /api/me/messages and the desktop app). */
async function ask(user: { sub: string; name?: string | null }, id: string, message: string) {
  if (!message) return err('Write a message first', 400);
  const [flag] = await queryRows(
    `SELECT f.id::text, f.employee_id::text, p.account_status FROM integrity_flags f JOIN public.profiles p ON p.id = f.employee_id
      WHERE f.id = $1::uuid AND f.workspace_id = $2`,
    [id, WS],
  );
  if (!flag) return err('Flag not found', 404);
  if ((flag.account_status || 'active') !== 'active') return err('This person’s account is no longer active', 410);
  const title = `Message from ${user.name || 'your manager'}`;
  const metadata = { from_id: user.sub, from_name: user.name || null, integrity_flag_id: id };
  const [row] = await queryRows(
    `INSERT INTO alerts (employee_id, alert_type, title, description, severity, status, metadata)
     VALUES ($1, 'message', $2, $3, 'low', 'open', $4) RETURNING id, created_at`,
    [flag.employee_id, title, message, metadata],
  );
  // Remember that the person was asked (shown on the flag).
  await queryRows(
    `UPDATE integrity_flags
        SET evidence = jsonb_set(COALESCE(evidence, '{}'::jsonb), '{asks}',
                       COALESCE(evidence->'asks', '[]'::jsonb) || jsonb_build_array(jsonb_build_object('at', NOW(), 'by', $2::text, 'byName', $3::text))),
            updated_at = NOW()
      WHERE id = $1::uuid AND workspace_id = $4`,
    [id, user.sub, user.name || null, WS],
  );
  try {
    await emitSocketEvent('new-alert', {
      id: row.id, employee_id: flag.employee_id, alert_type: 'message', title, description: message, severity: 'low', status: 'open',
      metadata, is_read: false, sent_at: row.created_at, created_at: row.created_at,
    }, { toEmployeeId: flag.employee_id });
  } catch { /* real-time delivery is best effort */ }
  return ok({ ok: true, messageId: String(row.id) }, 201);
}

export const PUT = tenantRoute(async function PUT(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await canDo(user.sub, user.role, 'integrity', 'u'))) return err('Your role can’t change integrity sensitivity', 403);
  const body = await req.json().catch(() => ({}));
  try {
    const current = await loadIntegritySettings();
    const next = cleanSettings(body, current);
    if (typeof next === 'string') return err(next, 400);
    await queryRows(
      `INSERT INTO insights_settings (workspace_id, integrity_threshold, integrity_ignore_calls, jiggler_processes, updated_by, updated_at)
       VALUES ($1, $2, $3, $4::text[], $5, NOW())
       ON CONFLICT (workspace_id) DO UPDATE SET integrity_threshold = EXCLUDED.integrity_threshold,
              integrity_ignore_calls = EXCLUDED.integrity_ignore_calls, jiggler_processes = EXCLUDED.jiggler_processes,
              updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [WS, next.threshold, next.ignoreCalls, next.jigglerProcesses, user.sub],
    );
    return ok({ ok: true, settings: next });
  } catch (e: any) {
    if (isMissingSchema(e)) return err(MIGRATION_NEEDED, 503);
    console.error('PUT /api/integrity error:', e?.message || e);
    return err('Couldn’t save the sensitivity', 500);
  }
});
