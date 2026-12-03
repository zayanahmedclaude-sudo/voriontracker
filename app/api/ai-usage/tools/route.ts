import { NextRequest } from 'next/server';
import { err, ok, requireAuth } from '@/lib/api';
import { queryRows } from '@/lib/db';
import { isMissingSchema } from '@/lib/access';
import { canDo } from '@/lib/workforce';
import { DEFAULT_WORKSPACE_ID } from '@/lib/workforce-jobs';
import {
  AI_TOOL_STATUSES, AI_USAGE_MIGRATION_NEEDED, cleanApps, cleanDomains, cleanName, cleanTitles, getAiTool, isUuid,
  listAiTools, mapTool, syncToolWebsiteBlocks, type AiTool, type AiToolStatus, type BlockSync,
} from '@/lib/ai-usage';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// The maintainable AI tool list (AI tool usage, Settings → Tracking).
//   GET                                                         { migrated, tools, can }
//   POST   { name, domains[], titleKeywords[], appNames[] }      add a tool (AI usage c)
//   PATCH  { id, status?, name?, domains?, titleKeywords?, appNames? }   (AI usage u)
//   DELETE ?id=                                                  custom tools only (AI usage u)
// A blocked tool's websites are blocked for all departments (lib/ai-usage.ts).

const COLS = 'id, name, domains, title_keywords, app_names, status, is_builtin, updated_at';

async function blocksFor(tool: AiTool): Promise<{ blocks?: BlockSync; blockError?: string }> {
  try {
    return { blocks: await syncToolWebsiteBlocks(tool) };
  } catch (e: any) {
    console.error('[ai-usage] website block sync failed:', e?.message || e);
    return { blockError: 'The status was saved, but the website blocks couldn’t be updated. Check Policies → Websites.' };
  }
}

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  const [r, c, u] = await Promise.all([
    canDo(user.sub, user.role, 'aiusage', 'r'), canDo(user.sub, user.role, 'aiusage', 'c'), canDo(user.sub, user.role, 'aiusage', 'u'),
  ]);
  if (!r) return err('Your role can’t see AI tool usage', 403);
  try {
    return ok({ migrated: true, tools: await listAiTools(), can: { c, u } });
  } catch (e) {
    if (isMissingSchema(e)) return ok({ migrated: false, tools: [], can: { c, u } });
    console.error('GET /api/ai-usage/tools error:', (e as any)?.message || e);
    return err('Couldn’t load AI tools', 500);
  }
});

export const POST = tenantRoute(async function POST(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await canDo(user.sub, user.role, 'aiusage', 'c'))) return err('Your role can’t add AI tools', 403);
  const body = await req.json().catch(() => ({}));
  const name = cleanName(body?.name);
  if ('error' in name) return err(name.error, 400);
  const domains = cleanDomains(body?.domains);
  if ('error' in domains) return err(domains.error, 400);
  const titles = cleanTitles(body?.titleKeywords);
  if ('error' in titles) return err(titles.error, 400);
  const apps = cleanApps(body?.appNames);
  if ('error' in apps) return err(apps.error, 400);
  // The desktop app matches tab titles and app names (websites are for blocking),
  // so a tool without either is matched on its name as a tab title.
  if (!titles.value.length && !apps.value.length) titles.value.push(name.value.toLowerCase());
  try {
    const [row] = await queryRows(
      `INSERT INTO ai_tools (workspace_id, name, domains, title_keywords, app_names, created_by)
       VALUES ($1, $2, $3::text[], $4::text[], $5::text[], $6) RETURNING ${COLS}`,
      [DEFAULT_WORKSPACE_ID, name.value, domains.value, titles.value, apps.value, user.sub],
    );
    return ok({ tool: mapTool(row) }, 201);
  } catch (e: any) {
    if (isMissingSchema(e)) return err(AI_USAGE_MIGRATION_NEEDED, 503);
    if (e?.code === '23505') return err('A tool with that name is already on the list', 409);
    console.error('POST /api/ai-usage/tools error:', e?.message || e);
    return err('Couldn’t add the tool', 500);
  }
});

export const PATCH = tenantRoute(async function PATCH(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await canDo(user.sub, user.role, 'aiusage', 'u'))) return err('Your role can’t change AI tools', 403);
  const body = await req.json().catch(() => ({}));
  const id = String(body?.id ?? '');
  if (!isUuid(id)) return err('id is required', 400);

  const sets: string[] = [];
  const values: unknown[] = [DEFAULT_WORKSPACE_ID, id];
  const next: Record<string, string[]> = {};
  const set = (col: string, v: unknown, cast = '') => { values.push(v); sets.push(`${col} = $${values.length}${cast}`); };
  if (body?.status !== undefined) {
    if (!AI_TOOL_STATUSES.includes(body.status)) return err('status must be approved, not_reviewed or blocked', 400);
    set('status', body.status as AiToolStatus);
  }
  if (body?.name !== undefined) {
    const v = cleanName(body.name);
    if ('error' in v) return err(v.error, 400);
    set('name', v.value);
  }
  for (const [key, col, clean] of [
    ['domains', 'domains', cleanDomains], ['titleKeywords', 'title_keywords', cleanTitles], ['appNames', 'app_names', cleanApps],
  ] as const) {
    if (body?.[key] === undefined) continue;
    const v = clean(body[key]);
    if ('error' in v) return err(v.error, 400);
    next[key] = v.value;
    set(col, v.value, '::text[]');
  }
  if (!sets.length) return err('Nothing to change', 400);

  try {
    const before = await getAiTool(id);
    if (!before) return err('Tool not found', 404);
    if (!(next.titleKeywords ?? before.titleKeywords).length && !(next.appNames ?? before.appNames).length) {
      return err('Keep at least one tab title keyword or app name so the desktop app can recognise the tool', 400);
    }
    const [row] = await queryRows(
      `UPDATE ai_tools SET ${sets.join(', ')}, updated_at = NOW() WHERE workspace_id = $1 AND id = $2 RETURNING ${COLS}`,
      values,
    );
    if (!row) return err('Tool not found', 404);
    const tool = mapTool(row);
    // Website blocks follow the status and the domain list.
    const blockChange = before.status === 'blocked' || tool.status === 'blocked';
    const sync = blockChange ? await blocksFor(tool) : {};
    return ok({ tool, ...sync });
  } catch (e: any) {
    if (isMissingSchema(e)) return err(AI_USAGE_MIGRATION_NEEDED, 503);
    if (e?.code === '23505') return err('A tool with that name is already on the list', 409);
    console.error('PATCH /api/ai-usage/tools error:', e?.message || e);
    return err('Couldn’t save the tool', 500);
  }
});

export const DELETE = tenantRoute(async function DELETE(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await canDo(user.sub, user.role, 'aiusage', 'u'))) return err('Your role can’t remove AI tools', 403);
  const id = String(req.nextUrl.searchParams.get('id') ?? '');
  if (!isUuid(id)) return err('id is required', 400);
  try {
    const tool = await getAiTool(id);
    if (!tool) return err('Tool not found', 404);
    if (tool.builtin) return err('Built-in tools can’t be deleted. Block it or edit it instead.', 400);
    // Remove the website blocks it added first (its usage rows go with it).
    const sync = tool.status === 'blocked' ? await blocksFor({ ...tool, status: 'not_reviewed' }) : {};
    if ('blockError' in sync && sync.blockError) return err('Couldn’t remove this tool’s website blocks, so it wasn’t deleted. Try again.', 500);
    await queryRows(`DELETE FROM ai_tools WHERE workspace_id = $1 AND id = $2 AND is_builtin = FALSE`, [DEFAULT_WORKSPACE_ID, id]);
    return ok({ success: true, ...sync });
  } catch (e: any) {
    if (isMissingSchema(e)) return err(AI_USAGE_MIGRATION_NEEDED, 503);
    console.error('DELETE /api/ai-usage/tools error:', e?.message || e);
    return err('Couldn’t delete the tool', 500);
  }
});
