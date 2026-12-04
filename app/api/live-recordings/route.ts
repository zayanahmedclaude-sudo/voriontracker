import { NextRequest } from 'next/server';
import { ListObjectsV2Command } from '@aws-sdk/client-s3';
import { sql, wsId } from '@/lib/db';
import { requireAuth, ok, err } from '@/lib/api';
import { AGENT_TRACKED_ROLES, canAccessLiveMonitor, normalizeRole } from '@/lib/roles';
import { deleteR2Objects, getR2Bucket, getR2Client, getR2KeyFromUrl, getR2PublicUrl, isR2Url } from '@/lib/r2';
import { recordingOwner } from '@/lib/recording-files';
import { tenantRoute } from '@/lib/tenant-context';

// Live-view recordings. The video files live in R2 under
//   live-recordings/<employeeId>/live-<startMs>[-<durationSec>].webm
// with no database row (see lib/recording-files.ts), so the list is read
// from R2 and scoped to people in this workspace.
//   GET    ?userId=…        newest first (max 300)
//   POST   { employeeId, fileUrl, … }   upload confirmation
//   DELETE { key }          delete one recording

const MAX = 300;

async function canManageLiveRecording(user: any, employeeId: string) {
  if (!canAccessLiveMonitor(normalizeRole(user.role))) return false;
  const rows = await sql`
    SELECT 1
    FROM public.profiles employee
    WHERE employee.id = ${employeeId}
      AND employee.workspace_id = ${wsId()}
      AND employee.role = ANY(${AGENT_TRACKED_ROLES})
    LIMIT 1
  `;
  return rows.length > 0;
}

/** Start time and length from the file name (pure). */
function parseRecordingName(key: string) {
  const m = /live-(\d{12,14})(?:-(\d+))?\.webm$/.exec(key);
  return { startMs: m ? Number(m[1]) : null, durationSec: m?.[2] ? Number(m[2]) : null };
}

export const GET = tenantRoute(async function GET(request: NextRequest) {
  const user = await requireAuth(request);
  if ('status' in user) return user;
  if (!canAccessLiveMonitor(normalizeRole(user.role))) return err('Forbidden', 403);

  try {
    const filterUserId = request.nextUrl.searchParams.get('userId') || '';
    const people: Array<{ id: string; full_name: string | null; email: string | null }> = await sql`
      SELECT id, full_name, email
      FROM public.profiles
      WHERE workspace_id = ${wsId()}
        AND role = ANY(${AGENT_TRACKED_ROLES})
    `;
    const names = new Map(people.map((p) => [String(p.id).toLowerCase(), p.full_name || p.email || 'Unknown']));
    const ids = filterUserId ? [filterUserId.toLowerCase()].filter((id) => names.has(id)) : [...names.keys()];

    const client = getR2Client();
    const Bucket = getR2Bucket();
    const items: Array<{ key: string; url: string; employeeId: string; userName: string; startedAt: string; durationSec: number | null; size: number }> = [];
    // One listing per person keeps other workspaces' files out of reach;
    // listings run a few at a time so a large team still loads quickly.
    const listPerson = async (id: string) => {
      let token: string | undefined;
      do {
        const page = await client.send(new ListObjectsV2Command({ Bucket, Prefix: `live-recordings/${id}/`, ContinuationToken: token, MaxKeys: 1000 }));
        for (const o of page.Contents || []) {
          if (!o.Key || recordingOwner(o.Key) !== id) continue;
          const { startMs, durationSec } = parseRecordingName(o.Key);
          const started = startMs ? new Date(startMs) : o.LastModified || new Date(0);
          items.push({
            key: o.Key,
            url: getR2PublicUrl(o.Key),
            employeeId: id,
            userName: names.get(id) || 'Unknown',
            startedAt: started.toISOString(),
            durationSec,
            size: o.Size || 0,
          });
        }
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (token && items.length < MAX * 4);
    };
    const queue = [...ids];
    await Promise.all(Array.from({ length: Math.min(8, queue.length) }, async () => {
      for (let id = queue.shift(); id; id = queue.shift()) await listPerson(id);
    }));
    items.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    return ok(items.slice(0, MAX));
  } catch (error: any) {
    console.error('[live-recordings] list failed', error?.message || error);
    return err('Couldn’t load recordings', 500);
  }
});

export const POST = tenantRoute(async function POST(request: NextRequest) {
  const user = await requireAuth(request);
  if ('status' in user) return user;

  try {
    if (!request.headers.get('content-type')?.includes('application/json')) {
      return err('Legacy recording uploads are disabled. Upload video bytes directly to R2, then POST recording metadata.', 410);
    }

    const body = await request.json();
    const employeeId = String(body?.employeeId || '');
    if (!employeeId) return err('Employee id is required.', 400);
    if (!(await canManageLiveRecording(user, employeeId))) return err('Forbidden', 403);

    const fileUrl = String(body?.fileUrl || '');
    if (!isR2Url(fileUrl)) return err('Invalid recording URL.', 400);

    return ok({
      ok: true,
      employeeId,
      adminId: user.sub,
      startTime: String(body?.startTime || new Date().toISOString()),
      endTime: String(body?.endTime || new Date().toISOString()),
      duration: Number(body?.duration || 0),
      fileUrl,
    });
  } catch (error: any) {
    console.error('[live-recordings] failed', error?.stack || error);
    return err(error?.message || 'Recording upload failed', 500);
  }
});

export const DELETE = tenantRoute(async function DELETE(request: NextRequest) {
  const user = await requireAuth(request);
  if ('status' in user) return user;
  const body = await request.json().catch(() => ({}));
  const key = String(body?.key || getR2KeyFromUrl(body?.url) || '');
  const owner = key.startsWith('live-recordings/') ? recordingOwner(key) : null;
  if (!owner) return err('Invalid recording', 400);
  try {
    if (!(await canManageLiveRecording(user, owner))) return err('Forbidden', 403);
    await deleteR2Objects([key]);
    return ok({ ok: true });
  } catch (error: any) {
    console.error('[live-recordings] delete failed', error?.message || error);
    return err('Couldn’t delete the recording', 500);
  }
});
