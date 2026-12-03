import { NextRequest } from 'next/server';
import { requireAuth, err } from '@/lib/api';
import { requireAgentProtocol } from '@/lib/screenshot-protocol';
import { agentOk } from '@/lib/agent-version';
import { isMissingSchema } from '@/lib/access';
import { MAX_WINDOWS_PER_POST, cleanWindow, type InputWindow } from '@/lib/integrity';
import { ingestInputWindows, loadIntegritySettings } from '@/app/api/integrity/store';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// Input statistics from the desktop app (Activity integrity, Phase 6).
//   POST { windows: [W, ...] }   up to 50 windows of ~5 minutes; see lib/integrity.ts for W.
// Counts and gap statistics only: never which keys, typed text or window titles.
// Windows older than 3 days, ending more than 10 minutes in the future or
// longer than 15 minutes are dropped. Before migrations/20261212_insights.sql
// the answer is { stored: 0, migrated: false } so the app doesn't retry.
export const POST = tenantRoute(async function POST(req: NextRequest) {
  const protocolError = requireAgentProtocol(req);
  if (protocolError) return protocolError;
  const user = await requireAuth(req);
  if ('status' in user) return user;

  const body = await req.json().catch(() => null);
  if (!body || !Array.isArray(body.windows)) return err('Send { windows: [...] }', 400);
  const now = new Date();
  const seen = new Set<string>();
  const windows: InputWindow[] = [];
  for (const raw of body.windows.slice(0, MAX_WINDOWS_PER_POST)) {
    const w = cleanWindow(raw, now);
    if (!w || seen.has(w.start)) continue;
    seen.add(w.start);
    windows.push(w);
  }
  windows.sort((a, b) => a.start.localeCompare(b.start));
  const dropped = Math.min(body.windows.length, MAX_WINDOWS_PER_POST) - windows.length;

  try {
    const settings = await loadIntegritySettings();
    const r = await ingestInputWindows(user.sub, windows, settings);
    return agentOk(req, user, { migrated: true, stored: r.stored, dropped, flagged: r.flagged, extended: r.extended });
  } catch (e: any) {
    if (isMissingSchema(e)) return agentOk(req, user, { stored: 0, dropped, migrated: false });
    console.error('POST /api/agent/input-stats error:', e?.message || e);
    return err('Internal server error', 500);
  }
});
