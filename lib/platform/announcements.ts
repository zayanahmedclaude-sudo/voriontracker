// Announcements a workspace should see right now (Phase 7, P5).
// Used by the tenant endpoint GET /api/announcements and the console preview.

import { pq } from './db';

export type LiveAnnouncement = { id: string; title: string; body: string; tone: 'info' | 'warning'; starts_at: string };

export async function liveAnnouncementsFor(workspaceId: string): Promise<LiveAnnouncement[]> {
  return pq<LiveAnnouncement>(
    `SELECT a.id, a.title, a.body, a.tone, a.starts_at
       FROM announcements a
       JOIN workspaces w ON w.id = $1
      WHERE a.retracted_at IS NULL
        AND a.channel IN ('banner', 'banner_email')
        AND a.starts_at <= now() AND (a.ends_at IS NULL OR a.ends_at > now())
        AND (a.audience_type = 'all'
             OR (a.audience_type = 'plan' AND a.audience_value = w.plan)
             OR (a.audience_type = 'tenant' AND a.audience_value = w.id::text))
      ORDER BY a.starts_at DESC
      LIMIT 3`,
    [workspaceId],
  );
}
