import { NextRequest } from 'next/server';
import { err, ok, requireAuth } from '@/lib/api';
import { queryRows, wsId } from '@/lib/db';
import { isMissingSchema } from '@/lib/access';
import { isIsoDate } from '@/lib/portal';
import { addDays, currentShiftDate } from '@/lib/shifts';
import { WORKFORCE_MIGRATION_NEEDED, canDo, projectTime, trackedPeople } from '@/lib/workforce';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// Projects (Workforce → Projects). Time is matched from tracked app usage:
// a work segment counts for the first project whose app names match it (and,
// when the project lists members, only for those people).
//   GET ?start=&end=                       projects, tasks and time (default: last 7 shift days)
//   POST { name, clientId? | clientName?, code?, apps[], memberIds[] }   new project (clientId once Clients is migrated)
//   POST { projectId, task: { name, code?, apps[] } }               new task
//   PATCH { id, name?, clientName?, code?, apps?, memberIds?, archived? }
//   DELETE { id } | { taskId }
// Needs Projects r / c / u / d.

const list = (v: unknown, max = 30) =>
  (Array.isArray(v) ? v : String(v ?? '').split(','))
    .map((x) => String(x).trim()).filter(Boolean).slice(0, max).map((x) => x.slice(0, 80));
const text = (v: unknown, max: number) => (String(v ?? '').trim().slice(0, max) || null);

// Phase 5 links a project to a client account (projects.client_id). Before that
// migration only the free-text client name exists.
// Only a positive answer is cached, so applying the migration needs no restart.
let clientLinkSeen = false;
const hasClientLink = async () => clientLinkSeen || (clientLinkSeen = (await queryRows(
  `SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'projects' AND column_name = 'client_id'`,
)).length > 0);

/** { id, name } of the client to link: '' / null clears it; undefined leaves it. A text name is kept for older readers. */
async function clientLink(body: any): Promise<{ id: string | null; name: string | null } | undefined | string> {
  if (body?.clientId === undefined) return undefined;
  const id = String(body.clientId ?? '').trim();
  if (!id) return { id: null, name: null };
  const [c] = await queryRows(`SELECT id::text, name FROM clients WHERE id::text = $1 AND workspace_id = $2`, [id, wsId()]);
  return c ? { id: c.id, name: c.name } : 'Client not found';
}

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await canDo(user.sub, user.role, 'projects', 'r'))) return err('Your role can’t see projects', 403);
  const sp = req.nextUrl.searchParams;
  const today = currentShiftDate();
  const end = isIsoDate(sp.get('end')) ? String(sp.get('end')) : today;
  const start = isIsoDate(sp.get('start')) && String(sp.get('start')) <= end && String(sp.get('start')) >= addDays(end, -31) ? String(sp.get('start')) : addDays(end, -6);
  const [cc, cu, cd] = await Promise.all([
    canDo(user.sub, user.role, 'projects', 'c'), canDo(user.sub, user.role, 'projects', 'u'), canDo(user.sub, user.role, 'projects', 'd'),
  ]);
  try {
    let projects: any[] = [];
    let tasks: any[] = [];
    try {
      [projects, tasks] = await Promise.all([
        queryRows(`SELECT id::text, name, client_name, ${(await hasClientLink()) ? 'client_id::text' : 'NULL::text'} AS client_id, code, match_apps, member_ids::text[] AS member_ids, created_at FROM projects WHERE workspace_id = $1 AND NOT archived ORDER BY created_at`, [wsId()]),
        queryRows(`SELECT id::text, project_id::text, code, name, match_apps FROM project_tasks WHERE workspace_id = $1 ORDER BY created_at`, [wsId()]),
      ]);
    } catch (e) {
      if (isMissingSchema(e)) return ok({ migrated: false, projects: [], topApps: [], people: [], start, end, can: { c: cc, u: cu, d: cd } });
      throw e;
    }
    const rules = projects.map((p) => ({
      id: p.id, name: p.name, apps: p.match_apps || [], members: p.member_ids || [],
      tasks: tasks.filter((t) => t.project_id === p.id).map((t) => ({ id: t.id, name: t.name, apps: t.match_apps || [] })),
    }));
    const [{ result, topApps }, people] = await Promise.all([projectTime(rules, start, end), trackedPeople()]);
    const names = new Map(people.map((p) => [p.id, p.name]));
    const clients = await queryRows(`SELECT id::text, name FROM clients WHERE workspace_id = $1 AND status <> 'archived' ORDER BY lower(name)`, [wsId()]).catch(() => [] as any[]);
    return ok({
      migrated: true, start, end, today, can: { c: cc, u: cu, d: cd }, topApps, clients,
      people: people.map((p) => ({ id: p.id, name: p.name })),
      projects: projects.map((p) => {
        const t = result.get(p.id)!;
        return {
          ...p,
          totalMin: Math.round(t.total),
          unassignedMin: Math.round(t.unassigned),
          tasks: tasks.filter((x) => x.project_id === p.id).map((x) => ({ ...x, min: Math.round(t.tasks.get(x.id) || 0) })),
          people: [...t.people.entries()].sort((a, b) => b[1] - a[1]).map(([id, min]) => ({ id, name: names.get(id) || 'Former employee', min: Math.round(min) })),
        };
      }),
    });
  } catch (e) {
    console.error('GET /api/projects error:', (e as any)?.message || e);
    return err('Couldn’t load projects', 500);
  }
});

export const POST = tenantRoute(async function POST(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await canDo(user.sub, user.role, 'projects', 'c'))) return err('Your role can’t add projects', 403);
  const body = await req.json().catch(() => ({}));
  try {
    if (body?.projectId) {
      const name = text(body?.task?.name, 120);
      if (!name) return err('Name the task', 400);
      const [row] = await queryRows(
        `INSERT INTO project_tasks (project_id, code, name, match_apps, workspace_id)
         SELECT id, $2, $3, $4, workspace_id FROM projects WHERE id::text = $1 AND workspace_id = $5 RETURNING id`,
        [String(body.projectId), text(body.task.code, 30), name, list(body.task.apps), wsId()],
      );
      if (!row) return err('Project not found', 404);
      return ok({ id: row.id }, 201);
    }
    const name = text(body?.name, 120);
    if (!name) return err('Name the project', 400);
    const apps = list(body?.apps);
    if (!apps.length) return err('Add at least one app or keyword so time can be matched', 400);
    const tracked = new Set((await trackedPeople()).map((p) => p.id));
    const members = list(body?.memberIds, 500).filter((id) => tracked.has(id));
    const link = (await hasClientLink()) ? await clientLink(body) : undefined;
    if (typeof link === 'string') return err(link, 400);
    const [row] = await queryRows(
      `INSERT INTO projects (name, client_name, code, match_apps, member_ids, created_by, workspace_id) VALUES ($1, $2, $3, $4, $5::uuid[], $6, $7) RETURNING id`,
      [name, link ? link.name : text(body?.clientName, 120), text(body?.code, 30), apps, members, user.sub, wsId()],
    );
    if (link?.id) await queryRows(`UPDATE projects SET client_id = $2 WHERE id = $1 AND workspace_id = $3`, [row.id, link.id, wsId()]);
    return ok({ id: row.id }, 201);
  } catch (e) {
    if (isMissingSchema(e)) return err(WORKFORCE_MIGRATION_NEEDED, 503);
    console.error('POST /api/projects error:', (e as any)?.message || e);
    return err('Couldn’t save the project', 500);
  }
});

export const PATCH = tenantRoute(async function PATCH(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await canDo(user.sub, user.role, 'projects', 'u'))) return err('Your role can’t change projects', 403);
  const body = await req.json().catch(() => ({}));
  try {
    const [p] = await queryRows(`SELECT * FROM projects WHERE id::text = $1 AND workspace_id = $2`, [String(body?.id ?? ''), wsId()]);
    if (!p) return err('Project not found', 404);
    const tracked = new Set((await trackedPeople()).map((x) => x.id));
    const apps = body?.apps !== undefined ? list(body.apps) : p.match_apps;
    if (!apps.length) return err('Keep at least one app or keyword', 400);
    const link = (await hasClientLink()) ? await clientLink(body) : undefined;
    if (typeof link === 'string') return err(link, 400);
    if (link) await queryRows(`UPDATE projects SET client_id = $2 WHERE id = $1 AND workspace_id = $3`, [p.id, link.id, wsId()]);
    await queryRows(
      `UPDATE projects SET name = $2, client_name = $3, code = $4, match_apps = $5, member_ids = $6::uuid[], archived = $7 WHERE id = $1 AND workspace_id = $8`,
      [
        p.id,
        body?.name !== undefined ? text(body.name, 120) || p.name : p.name,
        link ? link.name : body?.clientName !== undefined ? text(body.clientName, 120) : p.client_name,
        body?.code !== undefined ? text(body.code, 30) : p.code,
        apps,
        body?.memberIds !== undefined ? list(body.memberIds, 500).filter((id) => tracked.has(id)) : p.member_ids,
        body?.archived !== undefined ? !!body.archived : p.archived,
        wsId(),
      ],
    );
    return ok({ ok: true });
  } catch (e) {
    if (isMissingSchema(e)) return err(WORKFORCE_MIGRATION_NEEDED, 503);
    console.error('PATCH /api/projects error:', (e as any)?.message || e);
    return err('Couldn’t save the project', 500);
  }
});

export const DELETE = tenantRoute(async function DELETE(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await canDo(user.sub, user.role, 'projects', 'd'))) return err('Your role can’t delete projects', 403);
  const body = await req.json().catch(() => ({}));
  try {
    const rows = body?.taskId
      ? await queryRows(`DELETE FROM project_tasks WHERE id::text = $1 AND workspace_id = $2 RETURNING id`, [String(body.taskId), wsId()])
      : await queryRows(`DELETE FROM projects WHERE id::text = $1 AND workspace_id = $2 RETURNING id`, [String(body?.id ?? ''), wsId()]);
    if (!rows.length) return err('Not found', 404);
    return ok({ ok: true });
  } catch (e) {
    if (isMissingSchema(e)) return err(WORKFORCE_MIGRATION_NEEDED, 503);
    console.error('DELETE /api/projects error:', (e as any)?.message || e);
    return err('Couldn’t delete', 500);
  }
});
