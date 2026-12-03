import { NextRequest } from 'next/server';
import { err, ok, requireAuth } from '@/lib/api';
import { queryRows } from '@/lib/db';
import { isMissingSchema } from '@/lib/access';
import { canDo } from '@/lib/workforce';
import { AGENT_TRACKED_ROLES } from '@/lib/roles';
import { addDays, currentShiftDate, weekStartDate } from '@/lib/shifts';
import { DEFAULT_WORKSPACE_ID } from '@/lib/workforce-jobs';
import { AI_RANGES, daysBetween, listAiTools, type AiRange } from '@/lib/ai-usage';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// AI tool usage (prototype pAIUsage). Monitoring only: tool names and time.
//   GET ?range=week|lastweek|30d   (shift dates in the workspace zone)
//   { migrated, range:{from,to,prevFrom,prevTo,today}, can:{c,u},
//     tools:[{id,name,domains,titleKeywords,appNames,status,builtin,people,seconds,prevSeconds}],
//     people:[{id,name,team,seconds,prevSeconds,tools:[{id,name,seconds,prevSeconds}]}],
//     teams:[{id,name,active,users,pct}], daily:[{date,seconds}],
//     kpis:{peopleUsing,activePeople,approved,notReviewed,blocked,totalSeconds,prevTotalSeconds} }
// Only active tracked staff (AGENT_TRACKED_ROLES) are counted. The previous
// period has the same length: the same days of last week for "week", otherwise
// the days just before `from`.

function rangeOf(range: AiRange, today: string) {
  const ws = weekStartDate(today);
  if (range === 'lastweek') return { from: addDays(ws, -7), to: addDays(ws, -1) };
  if (range === '30d') return { from: addDays(today, -29), to: today };
  return { from: ws, to: today };
}

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  const [r, c, u] = await Promise.all([
    canDo(user.sub, user.role, 'aiusage', 'r'), canDo(user.sub, user.role, 'aiusage', 'c'), canDo(user.sub, user.role, 'aiusage', 'u'),
  ]);
  if (!r) return err('Your role can’t see AI tool usage', 403);

  const raw = String(req.nextUrl.searchParams.get('range') || 'week') as AiRange;
  const rangeKey: AiRange = AI_RANGES.includes(raw) ? raw : 'week';
  const today = currentShiftDate();
  const { from, to } = rangeOf(rangeKey, today);
  const len = daysBetween(from, to);
  // This week so far is compared with the same days of last week.
  const prevFrom = rangeKey === 'week' ? addDays(from, -7) : addDays(from, -len);
  const prevTo = addDays(prevFrom, len - 1);
  const range = { key: rangeKey, from, to, prevFrom, prevTo, today };
  const can = { c, u };

  try {
    const staff = await queryRows(
      `SELECT p.id::text, COALESCE(NULLIF(p.full_name, ''), p.email) AS name, p.department_id::text AS team_id, d.name AS team
         FROM public.profiles p LEFT JOIN departments d ON d.id = p.department_id
        WHERE p.role = ANY($1::text[]) AND COALESCE(p.account_status, 'active') = 'active'
        ORDER BY 2`,
      [AGENT_TRACKED_ROLES],
    );
    const staffIds = staff.map((s: any) => s.id);

    let tools;
    try {
      tools = await listAiTools();
    } catch (e) {
      if (isMissingSchema(e)) {
        return ok({
          migrated: false, range, can, tools: [], people: [], teams: [], daily: [],
          kpis: { peopleUsing: 0, activePeople: staff.length, approved: 0, notReviewed: 0, blocked: 0, totalSeconds: 0, prevTotalSeconds: 0 },
        });
      }
      throw e;
    }

    const [usage, dailyRows] = await Promise.all([
      queryRows(
        `SELECT employee_id::text AS employee_id, tool_id::text AS tool_id,
                COALESCE(SUM(seconds) FILTER (WHERE day BETWEEN $2::date AND $3::date), 0)::int AS cur,
                COALESCE(SUM(seconds) FILTER (WHERE day BETWEEN $4::date AND $5::date), 0)::int AS prev
           FROM ai_tool_usage
          WHERE workspace_id = $1 AND (day BETWEEN $2::date AND $3::date OR day BETWEEN $4::date AND $5::date)
            AND employee_id = ANY($6::uuid[])
          GROUP BY 1, 2`,
        [DEFAULT_WORKSPACE_ID, from, to, prevFrom, prevTo, staffIds],
      ),
      queryRows(
        `SELECT day::text AS date, SUM(seconds)::int AS seconds
           FROM ai_tool_usage
          WHERE workspace_id = $1 AND day BETWEEN $2::date AND $3::date AND employee_id = ANY($4::uuid[])
          GROUP BY 1`,
        [DEFAULT_WORKSPACE_ID, from, to, staffIds],
      ),
    ]);

    const toolName = new Map(tools.map((t) => [t.id, t.name]));
    const byTool = new Map<string, { people: Set<string>; seconds: number; prevSeconds: number }>();
    const byPerson = new Map<string, { seconds: number; prevSeconds: number; tools: Map<string, { seconds: number; prevSeconds: number }> }>();
    for (const row of usage as any[]) {
      if (!toolName.has(row.tool_id)) continue;
      const t = byTool.get(row.tool_id) || { people: new Set<string>(), seconds: 0, prevSeconds: 0 };
      t.seconds += row.cur; t.prevSeconds += row.prev;
      if (row.cur > 0) t.people.add(row.employee_id);
      byTool.set(row.tool_id, t);
      const p = byPerson.get(row.employee_id) || { seconds: 0, prevSeconds: 0, tools: new Map() };
      p.seconds += row.cur; p.prevSeconds += row.prev;
      p.tools.set(row.tool_id, { seconds: row.cur, prevSeconds: row.prev });
      byPerson.set(row.employee_id, p);
    }

    const people = staff
      .filter((s: any) => byPerson.has(s.id))
      .map((s: any) => {
        const p = byPerson.get(s.id)!;
        return {
          id: s.id, name: s.name, team: s.team || null, seconds: p.seconds, prevSeconds: p.prevSeconds,
          tools: [...p.tools.entries()]
            .map(([id, v]) => ({ id, name: toolName.get(id) || '', seconds: v.seconds, prevSeconds: v.prevSeconds }))
            .sort((a, b) => b.seconds - a.seconds),
        };
      })
      .sort((a: any, b: any) => b.seconds - a.seconds || b.prevSeconds - a.prevSeconds);

    // Adoption: share of each team's active people who used any AI tool in the range.
    const teamMap = new Map<string, { id: string | null; name: string; active: number; users: number }>();
    for (const s of staff as any[]) {
      const key = s.team_id || 'none';
      const t = teamMap.get(key) || { id: s.team_id || null, name: s.team || 'No team', active: 0, users: 0 };
      t.active += 1;
      if ((byPerson.get(s.id)?.seconds || 0) > 0) t.users += 1;
      teamMap.set(key, t);
    }
    const teams = [...teamMap.values()]
      .map((t) => ({ ...t, pct: t.active ? Math.round((t.users / t.active) * 100) : 0 }))
      .sort((a, b) => b.pct - a.pct || a.name.localeCompare(b.name));

    const perDay = new Map((dailyRows as any[]).map((d) => [d.date, d.seconds]));
    const daily = Array.from({ length: len }, (_, i) => {
      const date = addDays(from, i);
      return { date, seconds: perDay.get(date) || 0 };
    });

    const totalSeconds = people.reduce((a: number, p: any) => a + p.seconds, 0);
    const prevTotalSeconds = people.reduce((a: number, p: any) => a + p.prevSeconds, 0);
    return ok({
      migrated: true, range, can,
      tools: tools.map((t) => {
        const s = byTool.get(t.id);
        return { ...t, people: s?.people.size || 0, seconds: s?.seconds || 0, prevSeconds: s?.prevSeconds || 0 };
      }),
      people,
      teams,
      daily,
      kpis: {
        peopleUsing: people.filter((p: any) => p.seconds > 0).length,
        activePeople: staff.length,
        approved: tools.filter((t) => t.status === 'approved').length,
        notReviewed: tools.filter((t) => t.status === 'not_reviewed').length,
        blocked: tools.filter((t) => t.status === 'blocked').length,
        totalSeconds,
        prevTotalSeconds,
      },
    });
  } catch (e) {
    if (isMissingSchema(e)) {
      return ok({ migrated: false, range, can, tools: [], people: [], teams: [], daily: [], kpis: { peopleUsing: 0, activePeople: 0, approved: 0, notReviewed: 0, blocked: 0, totalSeconds: 0, prevTotalSeconds: 0 } });
    }
    console.error('GET /api/ai-usage error:', (e as any)?.message || e);
    return err('Couldn’t load AI tool usage', 500);
  }
});
