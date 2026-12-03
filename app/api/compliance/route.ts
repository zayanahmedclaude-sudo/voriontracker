import { NextRequest } from 'next/server';
import { err, ok } from '@/lib/api';
import { queryRows, wsId } from '@/lib/db';
import { isMissingSchema } from '@/lib/access';
import { AGENT_TRACKED_ROLES } from '@/lib/roles';
import { currentShiftDate } from '@/lib/shifts';
import { canDo, trackedPeople } from '@/lib/workforce';
import {
  DATA_REQUEST_DUE_DAYS, DEFAULT_RETENTION, LEGACY_NOTICE_TEXT, LEGACY_NOTICE_VERSION, ageDays, complianceGaps, loadNotices, loadRetention,
} from '@/lib/compliance';
import { complianceUser } from './_lib';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// Privacy & compliance (prototype pCompliance): everything the page shows.
//   GET   summary, notices + acknowledgments, retention, legal holds, data requests
// Changes live in the sub-routes:
//   PUT    /api/compliance/retention   { screenshotsDays, activityDays|null, recordingsDays|null }
//   GET    /api/compliance/preview     what a clean-up would delete now (read-only)
//   POST   /api/compliance/notices     { body }  publish the next notice version
//   POST   /api/compliance/remind      message everyone who hasn't acknowledged the current version
//   POST   /api/compliance/holds       { employeeId, reason }   PATCH { id } release
//   GET    /api/compliance/requests?id=   what erasing that person would delete (read-only)
//   POST   /api/compliance/requests    { id, action: 'export' | 'approve' | 'continue' | 'deny', note? }
// Needs Privacy & compliance r (GET) / u (changes). Works before
// migrations/20261212_insights.sql: { migrated: false } with today's defaults.

const DATA_KINDS = ['data_export', 'data_erasure'];

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await complianceUser(req, 'r');
  if ('status' in user) return user;
  const ws = wsId();
  const today = currentShiftDate();
  const can = { u: await canDo(user.sub, user.role, 'compliance', 'u') };
  try {
    const [retention, notices, active, everyone] = await Promise.all([
      loadRetention(ws),
      loadNotices(ws),
      trackedPeople(),
      queryRows(
        `SELECT id::text, COALESCE(full_name, email) AS name, COALESCE(account_status, 'active') AS status FROM public.profiles
          WHERE role = ANY($1::text[]) AND workspace_id = $2 ORDER BY 2`,
        [AGENT_TRACKED_ROLES, wsId()],
      ),
    ]);
    const lastScreenshotRun = await queryRows(`SELECT heartbeat_at FROM scheduled_job_leases WHERE job_name = 'screenshot-retention'`)
      .then((r) => r[0]?.heartbeat_at || null).catch(() => null);
    const people = active.map((p) => ({ id: p.id, name: p.name, department: p.department }));

    if (!retention.migrated || !notices) {
      return ok({
        migrated: false, today, can,
        retention: retention.settings, retentionUpdatedAt: null,
        notice: { version: 1, label: LEGACY_NOTICE_VERSION, body: LEGACY_NOTICE_TEXT, publishedAt: null, publishedBy: null },
        notices: [], people: people.map((p) => ({ ...p, consent: null, lastConsent: null })), everyone,
        holds: [], requests: [], lastCleanup: null, lastScreenshotRun,
        summary: { active: people.length, consented: 0, openRequests: 0, overdueRequests: 0, held: 0, gaps: [] },
      });
    }

    const current = notices[0] || { version: 1, label: LEGACY_NOTICE_VERSION, body: LEGACY_NOTICE_TEXT, publishedAt: null, publishedBy: null };
    const [consents, holds, requests, lastRun] = await Promise.all([
      queryRows(
        `SELECT employee_id::text AS employee_id, notice_version, accepted_at, source FROM monitoring_consents
          WHERE workspace_id = $1 ORDER BY accepted_at DESC`,
        [ws],
      ),
      queryRows(
        `SELECT h.id::text, h.employee_id::text, COALESCE(p.full_name, p.email) AS name, h.reason, h.placed_at, h.released_at,
                pb.full_name AS placed_by, rb.full_name AS released_by
           FROM legal_holds h JOIN public.profiles p ON p.id = h.employee_id
           LEFT JOIN public.profiles pb ON pb.id = h.placed_by LEFT JOIN public.profiles rb ON rb.id = h.released_by
          WHERE h.workspace_id = $1 AND (h.released_at IS NULL OR h.released_at > NOW() - INTERVAL '180 days')
          ORDER BY h.released_at IS NULL DESC, h.placed_at DESC`,
        [ws],
      ),
      queryRows(
        `SELECT r.id::text, r.employee_id::text, COALESCE(p.full_name, p.email) AS name, p.email, r.kind, r.reason, r.status,
                r.created_at, r.decided_at, r.decision_note, dp.full_name AS decided_by_name, r.history
           FROM employee_requests r JOIN public.profiles p ON p.id = r.employee_id
           LEFT JOIN public.profiles dp ON dp.id = r.decided_by
          WHERE r.workspace_id = $1 AND r.kind = ANY($2::text[])
            AND (r.status = 'pending' OR r.created_at > NOW() - INTERVAL '365 days')
          ORDER BY r.status = 'pending' DESC, r.created_at DESC LIMIT 300`,
        [ws, DATA_KINDS],
      ),
      queryRows(`SELECT run_key, ran_at, details FROM job_runs WHERE workspace_id = $1 AND job = 'retention' ORDER BY ran_at DESC LIMIT 1`, [ws])
        .then((r) => r[0] || null).catch(() => null),
    ]);

    // Each person's consent to the current version, and their latest consent of any version.
    const byPerson = new Map<string, { current: any; latest: any }>();
    for (const c of consents) {
      const e = byPerson.get(c.employee_id) || { current: null, latest: null };
      if (!e.latest) e.latest = c;
      if (Number(c.notice_version) === current.version && !e.current) e.current = c;
      byPerson.set(c.employee_id, e);
    }
    const label = (v: number) => notices.find((n) => n.version === v)?.label || `v${v}`;
    const shape = (c: any) => (c ? { version: Number(c.notice_version), label: label(Number(c.notice_version)), at: c.accepted_at, source: c.source } : null);
    const peopleOut = people.map((p) => ({ ...p, consent: shape(byPerson.get(p.id)?.current), lastConsent: shape(byPerson.get(p.id)?.latest) }));

    const now = new Date();
    const requestsOut = requests.map((r: any) => {
      const hist = Array.isArray(r.history) ? r.history : [];
      const progress = [...hist].reverse().find((h: any) => h && typeof h === 'object' && h.erasure);
      return {
        id: r.id, employeeId: r.employee_id, name: r.name, email: r.email, kind: r.kind, reason: r.reason, status: r.status,
        createdAt: r.created_at, decidedAt: r.decided_at, decisionNote: r.decision_note, decidedBy: r.decided_by_name,
        ageDays: ageDays(r.created_at, now),
        erasure: progress ? { done: !!progress.erasure.done, counts: progress.erasure.counts || {} } : null,
      };
    });
    const pending = requestsOut.filter((r) => r.status === 'pending');
    const activeHolds = holds.filter((h: any) => !h.released_at);
    const consented = peopleOut.filter((p) => p.consent).length;
    const overdue = pending.filter((r) => r.ageDays > DATA_REQUEST_DUE_DAYS).length;

    return ok({
      migrated: true, today, can,
      retention: retention.settings, retentionUpdatedAt: retention.updatedAt,
      notice: current, notices, people: peopleOut, everyone,
      holds, requests: requestsOut, lastCleanup: lastRun, lastScreenshotRun,
      summary: {
        active: peopleOut.length, consented, openRequests: pending.length, overdueRequests: overdue,
        held: new Set(activeHolds.map((h: any) => h.employee_id)).size,
        gaps: complianceGaps({
          activePeople: peopleOut.length, consentedCurrent: consented, overdueRequests: overdue, openRequests: pending.length,
          retention: retention.settings, noticeVersion: current.version,
        }),
      },
    });
  } catch (e) {
    // e.g. employee_requests.workspace_id or a Phase 6 table missing: same as before the migration.
    if (isMissingSchema(e)) {
      return ok({
        migrated: false, today, can, retention: DEFAULT_RETENTION, retentionUpdatedAt: null,
        notice: { version: 1, label: LEGACY_NOTICE_VERSION, body: LEGACY_NOTICE_TEXT, publishedAt: null, publishedBy: null },
        notices: [], people: [], everyone: [], holds: [], requests: [], lastCleanup: null, lastScreenshotRun: null,
        summary: { active: 0, consented: 0, openRequests: 0, overdueRequests: 0, held: 0, gaps: [] },
      });
    }
    console.error('GET /api/compliance error:', (e as any)?.message || e);
    return err('Couldn’t load Privacy & compliance', 500);
  }
});
