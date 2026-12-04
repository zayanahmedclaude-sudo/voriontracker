// AI tool usage (HourKeepr Phase 6): the maintainable AI tool list, input
// validation, and the website blocks a blocked tool adds.
//
// Monitoring only: the desktop app matches tools on the device and sends the
// tool id and seconds. Prompts, answers, URLs and window titles are never sent.
// Tables come from migrations/20261212_insights.sql; callers catch
// isMissingSchema() and show "migration needed" until it is applied.

import { queryRows, wsId } from './db';
import { createBlockedWebsite, deleteBlockedWebsite, normalizeBlockedDomain } from './security';
import { notifyPolicyChanged } from './policy-notify';
import { currentWorkspaceId } from './tenant-context';

export const AI_USAGE_MIGRATION = 'migrations/20261212_insights.sql';
export const AI_USAGE_MIGRATION_NEEDED = `AI tool usage needs ${AI_USAGE_MIGRATION} applied to the database first.`;

export type AiToolStatus = 'approved' | 'not_reviewed' | 'blocked';
export const AI_TOOL_STATUSES: AiToolStatus[] = ['approved', 'not_reviewed', 'blocked'];

export type AiTool = {
  id: string;
  name: string;
  domains: string[];
  titleKeywords: string[];
  appNames: string[];
  status: AiToolStatus;
  builtin: boolean;
  updatedAt: string | null;
};

const MAX_ENTRIES = 20;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown) => typeof v === 'string' && UUID.test(v);

const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/;

export function mapTool(r: any): AiTool {
  return {
    id: String(r.id),
    name: String(r.name),
    domains: r.domains || [],
    titleKeywords: r.title_keywords || [],
    appNames: r.app_names || [],
    status: AI_TOOL_STATUSES.includes(r.status) ? r.status : 'not_reviewed',
    builtin: !!r.is_builtin,
    updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : null,
  };
}

export async function listAiTools(workspaceId = currentWorkspaceId()): Promise<AiTool[]> {
  const rows = await queryRows(
    `SELECT id, name, domains, title_keywords, app_names, status, is_builtin, updated_at
       FROM ai_tools WHERE workspace_id = $1 ORDER BY lower(name)`,
    [workspaceId],
  );
  return rows.map(mapTool);
}

export async function getAiTool(id: string, workspaceId = currentWorkspaceId()): Promise<AiTool | null> {
  if (!isUuid(id)) return null;
  const rows = await queryRows(
    `SELECT id, name, domains, title_keywords, app_names, status, is_builtin, updated_at
       FROM ai_tools WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, id],
  );
  return rows[0] ? mapTool(rows[0]) : null;
}

/* ---------- input validation ---------- */

type Clean<T> = { value: T } | { error: string };

export function cleanName(v: unknown): Clean<string> {
  const name = String(v ?? '').trim().replace(/\s+/g, ' ');
  if (!name) return { error: 'Name the tool' };
  if (name.length > 80) return { error: 'The name can be at most 80 characters' };
  return { value: name };
}

function cleanList(v: unknown, label: string, each: (s: string) => string | null, bad: string): Clean<string[]> {
  if (v == null) return { value: [] };
  const raw = Array.isArray(v) ? v : String(v).split(/[,\n]/);
  const out: string[] = [];
  for (const item of raw) {
    const s = String(item ?? '').trim();
    if (!s) continue;
    const c = each(s);
    if (c === null) return { error: `${bad}: ${s.slice(0, 60)}` };
    if (!out.includes(c)) out.push(c);
  }
  if (out.length > MAX_ENTRIES) return { error: `At most ${MAX_ENTRIES} ${label}` };
  return { value: out };
}

/** Websites: lower case host names; a pasted scheme, path or port is dropped. */
export const cleanDomains = (v: unknown) => cleanList(v, 'websites', (s) => {
  const host = s.toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '').split(/[/?#]/)[0].replace(/:\d+$/, '').replace(/\.$/, '');
  return DOMAIN.test(host) ? host : null;
}, 'Not a website name (use e.g. chatgpt.com)');

/** Browser tab title parts, matched on the device (lower case). */
export const cleanTitles = (v: unknown) => cleanList(v, 'title keywords', (s) => {
  const t = s.toLowerCase().replace(/\s+/g, ' ');
  return t.length <= 80 ? t : null;
}, 'Title keywords can be at most 80 characters');

/** Desktop apps: process or app names, lower case, without .exe. */
export const cleanApps = (v: unknown) => cleanList(v, 'app names', (s) => {
  const a = s.toLowerCase().replace(/\.exe$/, '').trim();
  return a.length >= 1 && a.length <= 80 && !/[\\/:*?"<>|]/.test(a) ? a : null;
}, 'Not an app name (use the process name without .exe)');

/* ---------- website blocks for blocked tools ---------- */

// A blocked tool adds one "All departments" (global) website block per domain.
// The block's reason carries a marker with the tool id, so unblocking removes
// only the blocks the tool added. A domain that was already blocked globally by
// someone else is left alone (and is not removed on unblock).
const marker = (toolId: string) => `[ai-tool:${toolId}]`;

export type BlockSync = { added: string[]; removed: string[]; skipped: string[] };

export async function syncToolWebsiteBlocks(tool: Pick<AiTool, 'id' | 'name' | 'domains' | 'status'>): Promise<BlockSync> {
  const result: BlockSync = { added: [], removed: [], skipped: [] };
  const mine = await queryRows(
    `SELECT id, domain FROM blocked_websites WHERE scope_type = 'global' AND reason LIKE $1 AND workspace_id = $2`,
    [`%${marker(tool.id)}`, wsId()],
  ).catch((e: any) => {
    if (e?.code === '42P01') return [] as any[]; // website blocks never set up yet
    throw e;
  });
  // Same form createBlockedWebsite stores ("www.perplexity.ai" -> "perplexity.ai"),
  // so the comparison below does not delete and re-add rows on every sync.
  const want = new Set((tool.status === 'blocked' ? tool.domains : []).map(normalizeBlockedDomain).filter(Boolean));
  for (const row of mine) {
    if (want.has(row.domain)) { want.delete(row.domain); continue; }
    if (await deleteBlockedWebsite(String(row.id))) result.removed.push(row.domain);
  }
  for (const domain of want) {
    try {
      await createBlockedWebsite({ domain, reason: `Blocked AI tool: ${tool.name} ${marker(tool.id)}`, enabled: true, scopeType: 'global' });
      result.added.push(domain);
    } catch (e: any) {
      if (e?.code === '23505') { result.skipped.push(domain); continue; }
      throw e;
    }
  }
  if (result.added.length || result.removed.length) await notifyPolicyChanged('blocked-website');
  return result;
}

/* ---------- ranges ---------- */

export type AiRange = 'week' | 'lastweek' | '30d';
export const AI_RANGES: AiRange[] = ['week', 'lastweek', '30d'];

/** Whole days from `from` to `to`, inclusive. */
export function daysBetween(from: string, to: string) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
}
