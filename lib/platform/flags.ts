// Feature flags (Phase 7, P5). A flag is on for a workspace when an override
// says so, otherwise it follows the flag's default. Archived flags are off.
// Tenant code can call isFlagOn(key, workspaceId) once it knows its workspace.

import { pq } from './db';

const TTL_MS = 30_000;
let cache: { at: number; flags: Map<string, { def: boolean; on: Set<string>; off: Set<string> }> } | null = null;

async function load() {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.flags;
  const [flags, overrides] = await Promise.all([
    pq<{ key: string; default_enabled: boolean }>(`SELECT key, default_enabled FROM feature_flags WHERE archived_at IS NULL`),
    pq<{ flag_key: string; workspace_id: string; enabled: boolean }>(`SELECT flag_key, workspace_id, enabled FROM feature_flag_overrides`),
  ]);
  const map = new Map(flags.map((f) => [f.key, { def: f.default_enabled, on: new Set<string>(), off: new Set<string>() }]));
  for (const o of overrides) map.get(o.flag_key)?.[o.enabled ? 'on' : 'off'].add(o.workspace_id);
  cache = { at: Date.now(), flags: map };
  return map;
}

export function invalidateFlags() { cache = null; }

export async function isFlagOn(key: string, workspaceId: string) {
  try {
    const f = (await load()).get(key);
    if (!f) return false;
    if (f.on.has(workspaceId)) return true;
    if (f.off.has(workspaceId)) return false;
    return f.def;
  } catch {
    return false; // tables missing or database down: flags fail closed
  }
}

export function flagKeyFromName(name: string) {
  return name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60);
}
