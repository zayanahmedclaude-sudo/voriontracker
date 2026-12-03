import { NextRequest } from 'next/server';
import { requireAuth, err } from '@/lib/api';
import { queryRows } from '@/lib/db';
import { isMissingSchema } from '@/lib/access';
import { requireAgentProtocol } from '@/lib/screenshot-protocol';
import { agentOk } from '@/lib/agent-version';
import { currentShiftDate } from '@/lib/shifts';
import { isAgentTrackedRole, normalizeRole } from '@/lib/roles';
import { isUuid } from '@/lib/ai-usage';
import { DEFAULT_WORKSPACE_ID } from '@/lib/workforce-jobs';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// POST /api/agent/ai-usage   (desktop app, Bearer token, x-vorion-agent-protocol: 2)
//   { samples: [{ toolId: uuid, seconds: 1..900, at: ISO }] }   at most 200
// Adds seconds per person, tool and shift date. Only the tool id and seconds
// arrive: never prompts, answers, URLs or window titles. Unknown tool ids and
// samples older than 7 days or more than 10 minutes ahead are ignored.
// Before migrations/20261212_insights.sql: { stored: 0, migrated: false } so the
// agent drops the batch instead of retrying.

const MAX_SAMPLES = 200;
const MAX_SECONDS = 900;
const MAX_AGE_MS = 7 * 24 * 3600_000;
const MAX_AHEAD_MS = 10 * 60_000;
const DAY_CAP = 86_400;

export const POST = tenantRoute(async function POST(req: NextRequest) {
  const protocolError = requireAgentProtocol(req);
  if (protocolError) return protocolError;
  const user = await requireAuth(req);
  if ('status' in user) return user;

  const body = await req.json().catch(() => null);
  const samples = Array.isArray(body?.samples) ? body.samples : null;
  if (!samples) return err('samples must be an array', 400);
  if (samples.length > MAX_SAMPLES) return err(`At most ${MAX_SAMPLES} samples per request`, 400);
  // Only tracked staff appear in AI usage; anyone else's samples are dropped.
  if (!isAgentTrackedRole(normalizeRole(user.role))) return agentOk(req, user, { stored: 0, migrated: true });

  const now = Date.now();
  // Sum per tool and shift date first (currentShiftDate follows the workspace zone).
  const sums = new Map<string, number>();
  for (const s of samples) {
    const toolId = String(s?.toolId ?? '').toLowerCase();
    if (!isUuid(toolId)) continue;
    const seconds = Math.min(MAX_SECONDS, Math.max(0, Math.round(Number(s?.seconds))));
    if (!Number.isFinite(seconds) || seconds < 1) continue;
    const at = new Date(String(s?.at ?? ''));
    const t = at.getTime();
    if (!Number.isFinite(t) || t < now - MAX_AGE_MS || t > now + MAX_AHEAD_MS) continue;
    const key = `${toolId}|${currentShiftDate(at)}`;
    sums.set(key, Math.min(DAY_CAP, (sums.get(key) || 0) + seconds));
  }
  if (!sums.size) return agentOk(req, user, { stored: 0, migrated: true });

  try {
    const ids = [...new Set([...sums.keys()].map((k) => k.split('|')[0]))];
    const known = new Set((await queryRows(
      `SELECT id::text FROM ai_tools WHERE workspace_id = $1 AND id = ANY($2::uuid[])`,
      [DEFAULT_WORKSPACE_ID, ids],
    )).map((r: any) => r.id));
    const tools: string[] = [];
    const days: string[] = [];
    const secs: number[] = [];
    for (const [key, v] of sums) {
      const [toolId, day] = key.split('|');
      if (!known.has(toolId)) continue;
      tools.push(toolId); days.push(day); secs.push(v);
    }
    if (!tools.length) return agentOk(req, user, { stored: 0, migrated: true });
    await queryRows(
      `INSERT INTO ai_tool_usage (workspace_id, employee_id, tool_id, day, seconds, updated_at)
       SELECT $1, $2, u.tool_id, u.day, u.seconds, NOW()
         FROM unnest($3::uuid[], $4::date[], $5::int[]) AS u(tool_id, day, seconds)
       ON CONFLICT (workspace_id, employee_id, tool_id, day)
       DO UPDATE SET seconds = LEAST(${DAY_CAP}, ai_tool_usage.seconds + EXCLUDED.seconds), updated_at = NOW()`,
      [DEFAULT_WORKSPACE_ID, user.sub, tools, days, secs],
    );
    return agentOk(req, user, { stored: tools.length, migrated: true });
  } catch (e: any) {
    if (isMissingSchema(e)) return agentOk(req, user, { stored: 0, migrated: false });
    console.error('POST /api/agent/ai-usage error:', e?.message || e);
    return err('Internal server error', 500);
  }
});
