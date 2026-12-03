// app/api/sessions/route.ts
import { NextRequest } from 'next/server';
import { sql, wsId } from '@/lib/db';
import { requireAuth, ok, err } from '@/lib/api';
import { emitSocketEvent } from '@/lib/socket';
import { sendAttendanceWebhook } from '@/lib/erp-webhooks';
import { clampLimit } from '@/lib/request-security';
import { canMonitorAll, normalizeRole } from '@/lib/roles';
import { workspaceTimeZone, getAutoCheckoutCutoffForTimestamp, getTimelineWindowForDate } from '@/lib/shifts';
import { attemptPolicy, captureLocation, recordTimelineEvent } from '@/lib/timeline-service';
import { reconcileAutomaticCheckout } from '@/lib/attendance';
import { checkShiftLate } from '@/lib/webhooks';
import { tenantRoute } from '@/lib/tenant-context';

function employeeStatusPayload(user: any, status: string, appName?: string | null) {
  const timestamp = new Date().toISOString();
  return {
    employeeId: user.sub,
    employeeName: user.name,
    status,
    currentApp: appName || null,
    lastActivity: timestamp,
    timestamp,
  };
}


export const POST = tenantRoute(async function POST(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  const ws = wsId();

  const { action, sessionId, appName, location } = await req.json();
  // NOTE: "sessionId" here is actually the attendance.id, kept as the same
  // field name the client already sends to avoid changing the agent code.

  try {
    if (action === 'reconcile_auto_checkout') {
      const closedCount = await reconcileAutomaticCheckout(user.sub);
      if (closedCount > 0) {
        await emitSocketEvent('employee-status', employeeStatusPayload(user, 'checked_out', null), { toAdmins: true });
        await emitSocketEvent('employee-checked-out', employeeStatusPayload(user, 'checked_out', null), { toAdmins: true });
      }
      return ok({ ok: true, checkedOut: closedCount > 0, closedCount });
    }

    if (action === 'current') {
      await reconcileAutomaticCheckout(user.sub);
      const [attendance] = await sql`
        SELECT a.id, a.check_in,
          EXISTS(
            SELECT 1 FROM breaks b
            WHERE b.attendance_id = a.id AND b.end_time IS NULL
          ) AS on_break,
          -- Break totals so the desktop app can subtract breaks after a restart.
          (SELECT COALESCE(SUM(EXTRACT(EPOCH FROM (b.end_time - b.start_time))), 0) * 1000
             FROM breaks b WHERE b.attendance_id = a.id AND b.end_time IS NOT NULL) AS break_ms,
          (SELECT MAX(b.start_time) FROM breaks b WHERE b.attendance_id = a.id AND b.end_time IS NULL) AS break_started_at
        FROM attendance a
        WHERE a.workspace_id = ${ws} AND a.employee_id = ${user.sub} AND a.check_out IS NULL
        ORDER BY a.check_in DESC
        LIMIT 1
      `;
      return ok({
        sessionId: attendance?.id || null,
        checkIn: attendance?.check_in || null,
        status: attendance ? (attendance.on_break ? 'break' : 'active') : 'offline',
        breakMs: attendance ? Math.round(Number(attendance.break_ms) || 0) : null,
        breakStartedAt: attendance?.break_started_at ? new Date(attendance.break_started_at).getTime() : null,
      });
    }

    if (action === 'start') {
      await reconcileAutomaticCheckout(user.sub);
      const openRows = await sql`
        SELECT
          a.id,
          a.check_in,
          es.last_activity,
          GREATEST(
            a.check_in,
            COALESCE((
              SELECT MAX(s.captured_at)
              FROM screenshots s
              WHERE s.session_id = a.id
            ), a.check_in),
            COALESCE((
              SELECT MAX(b.start_time)
              FROM breaks b
              WHERE b.attendance_id = a.id
            ), a.check_in),
            COALESCE((
              SELECT MAX(b.end_time)
              FROM breaks b
              WHERE b.attendance_id = a.id
            ), a.check_in)
          ) AS session_last_activity
        FROM attendance a
        LEFT JOIN employee_status es ON es.employee_id = a.employee_id AND es.workspace_id = a.workspace_id
        WHERE a.workspace_id = ${ws}
          AND a.employee_id = ${user.sub}
          AND a.check_out IS NULL
        ORDER BY a.check_in DESC
      `;

      for (const row of openRows || []) {
        // Only trust activity that is tied to this attendance row. A fresh
        // agent login can update employee_status.last_activity long after the
        // original session was abandoned, which would otherwise inflate a
        // stale session into many fake hours.
        const effectiveEnd =
          row.session_last_activity && new Date(row.session_last_activity) > new Date(row.check_in)
            ? row.session_last_activity
            : row.check_in;

        await sql`
          UPDATE breaks
          SET end_time = ${effectiveEnd},
              duration_minutes = GREATEST(
                0,
                CEIL(EXTRACT(EPOCH FROM (${effectiveEnd}::timestamptz - start_time)) / 60)::int
              )
          WHERE workspace_id = ${ws} AND attendance_id = ${row.id}
            AND end_time IS NULL
        `;

        const breakResult = await sql`
          SELECT COALESCE(SUM(duration_minutes), 0) AS break_minutes
          FROM breaks
          WHERE workspace_id = ${ws} AND attendance_id = ${row.id}
        `;
        const breakMinutes = Number(breakResult?.[0]?.break_minutes || 0);

        await sql`
          UPDATE attendance
          SET check_out = ${effectiveEnd},
              total_minutes = GREATEST(
                0,
                FLOOR(EXTRACT(EPOCH FROM (${effectiveEnd}::timestamptz - check_in)) / 60)::int
                - ${breakMinutes}
              ),
              status = 'checked_out'
          WHERE id = ${row.id} AND workspace_id = ${ws}
        `;
      }

      const [attendance] = await sql`
        INSERT INTO attendance(employee_id, check_in, status, created_at, workspace_id)
        VALUES(${user.sub}, NOW(), 'working', NOW(), ${ws})
        RETURNING id, check_in
      `;

      await sql`
        INSERT INTO employee_status(employee_id, current_status, current_app, last_activity, updated_at, workspace_id)
        VALUES(${user.sub}, 'working', ${appName ?? null}, NOW(), NOW(), ${ws})
        ON CONFLICT (employee_id) DO UPDATE
        SET current_status = 'working', current_app = ${appName ?? null}, last_activity = NOW(), updated_at = NOW()
      `;

      await emitSocketEvent('employee-status', employeeStatusPayload(user, 'working', appName), { toAdmins: true });
      await emitSocketEvent('employee-work-started', employeeStatusPayload(user, 'working', appName), { toAdmins: true });
      await sendAttendanceWebhook({ event: 'attendance.check_in', user, attendanceId: attendance.id });
      checkShiftLate(user.sub, attendance.id, attendance.check_in); // webhooks: shift.late (first session of the shift only)
      if(location) {
        try {
          const evidence=await captureLocation(user.sub,location);
          await recordTimelineEvent(user.sub,{key:`${attendance.id}-location`,kind:'location',label:'Check-in location',detail:`${evidence.label}: ${evidence.latitude}, ${evidence.longitude} (accuracy ${evidence.accuracy}m). Geofence: ${evidence.within_bounds===true?'within bounds':evidence.within_bounds===false?'outside bounds':'unknown / uncertain'}.`,metadata:evidence});
        } catch(error:any) { console.warn('Check-in location unavailable',error.message); }
      }
      // Return the attendance id under the key the agent expects: sessionId
      return ok({ sessionId: attendance.id }, 201);
    }

    if (action === 'start_break') {
      const [attendance] = await sql`
        SELECT id FROM attendance
        WHERE workspace_id = ${ws}
          AND employee_id = ${user.sub}
          AND check_out IS NULL
        ORDER BY check_in DESC
        LIMIT 1
      `;

      if (!attendance) return err('No active attendance found', 400);

      // Retried request (reply lost): reuse the open break instead of adding one.
      const [openBreak] = await sql`
        SELECT id FROM breaks WHERE workspace_id = ${ws} AND attendance_id = ${attendance.id} AND end_time IS NULL
        ORDER BY start_time DESC LIMIT 1
      `;
      if (openBreak) return ok({ breakId: openBreak.id, alreadyOnBreak: true });

      const [brk] = await sql`
        INSERT INTO breaks(attendance_id, start_time, workspace_id)
        VALUES(${attendance.id}, NOW(), ${ws})
        RETURNING id
      `;

      await sql`
        UPDATE attendance
        SET total_minutes =
          GREATEST(
            0,
            FLOOR(EXTRACT(EPOCH FROM (NOW() - check_in)) / 60)::int
            - COALESCE((
              SELECT SUM(duration_minutes)
              FROM breaks
              WHERE workspace_id = ${ws}
                AND attendance_id = ${attendance.id}
                AND end_time IS NOT NULL
            ), 0)
          )
        WHERE id = ${attendance.id} AND workspace_id = ${ws}
      `;

      await sql`
        UPDATE attendance
        SET status = 'on_break'
        WHERE id = ${attendance.id} AND workspace_id = ${ws}
      `;

      await sql`
        INSERT INTO employee_status(employee_id, current_status, current_app, last_activity, updated_at, workspace_id)
        VALUES(${user.sub}, 'on_break', ${appName ?? null}, NOW(), NOW(), ${ws})
        ON CONFLICT (employee_id) DO UPDATE
        SET current_status = 'on_break', current_app = ${appName ?? null}, last_activity = NOW(), updated_at = NOW()
      `;

      await emitSocketEvent('employee-status', employeeStatusPayload(user, 'on_break', appName), { toAdmins: true });
      await emitSocketEvent('employee-break-started', employeeStatusPayload(user, 'on_break', appName), { toAdmins: true });
      await sendAttendanceWebhook({ event: 'attendance.break_start', user, attendanceId: attendance.id, breakId: brk.id });
      return ok({ breakId: brk.id }, 201);
    }

    if (action === 'end_break') {
      const [breakRecord] = await sql`
        SELECT b.id, b.attendance_id, b.start_time FROM breaks b
        JOIN attendance a ON a.id = b.attendance_id AND a.workspace_id = b.workspace_id
        WHERE a.workspace_id = ${ws}
          AND a.employee_id = ${user.sub}
          AND b.end_time IS NULL
        ORDER BY b.start_time DESC
        LIMIT 1
      `;

      // Retried request (reply lost) or already ended: report success, the
      // employee is working either way.
      if (!breakRecord) return ok({ alreadyEnded: true });

      await sql`
        UPDATE breaks
        SET end_time = NOW(),
            duration_minutes = CEIL(EXTRACT(EPOCH FROM (NOW() - ${breakRecord.start_time})) / 60)::int
        WHERE id = ${breakRecord.id} AND workspace_id = ${ws}
      `;

      await sql`
        UPDATE attendance
        SET status = 'working'
        WHERE id = ${breakRecord.attendance_id} AND workspace_id = ${ws}
      `;

      await sql`
        INSERT INTO employee_status(employee_id, current_status, current_app, last_activity, updated_at, workspace_id)
        VALUES(${user.sub}, 'working', ${appName ?? null}, NOW(), NOW(), ${ws})
        ON CONFLICT (employee_id) DO UPDATE
        SET current_status = 'working', current_app = ${appName ?? null}, last_activity = NOW(), updated_at = NOW()
      `;

      await emitSocketEvent('employee-status', employeeStatusPayload(user, 'working', appName), { toAdmins: true });
      await emitSocketEvent('employee-break-ended', employeeStatusPayload(user, 'working', appName), { toAdmins: true });
      await sendAttendanceWebhook({
        event: 'attendance.break_end',
        user,
        attendanceId: breakRecord.attendance_id,
        breakId: breakRecord.id,
      });
      return ok({ ok: true });
    }

    if (action === 'end' || action === 'checkout') {
      const policy=await attemptPolicy(user.sub);
      if(policy.flagged) {
        await recordTimelineEvent(user.sub,{kind:'security',label:'Attempted check-out early',flagged:true,detail:`Rejected: ${policy.remainingMinutes} minutes remain before assigned shift end.`,metadata:policy});
        return err(`Check-out rejected: ${policy.remainingMinutes} minutes remain in your assigned shift.`,409);
      }
      // sessionId from the client is the attendance.id. We try it first,
      // but always fall back to "most recent open session for this
      // employee" if it's missing OR if it no longer matches an open row
      // (e.g. it was already closed by a stale-session cleanup in
      // action === 'start', or the agent is holding onto an old/incorrect
      // id after a reconnect). Without this fallback, a mismatched sessionId
      // causes a hard 404 and the agent's checkout is silently dropped.
      let attendance;

      if (sessionId) {
        [attendance] = await sql`
          SELECT id, check_in FROM attendance
          WHERE id = ${sessionId} AND employee_id = ${user.sub} AND workspace_id = ${ws}
          LIMIT 1
        `;
      }

      if (!attendance) {
        [attendance] = await sql`
          SELECT id, check_in FROM attendance
          WHERE workspace_id = ${ws} AND employee_id = ${user.sub} AND check_out IS NULL
          ORDER BY check_in DESC
          LIMIT 1
        `;
      }

      if (!attendance) {
        [attendance] = await sql`
          SELECT id, check_in FROM attendance
          WHERE workspace_id = ${ws} AND employee_id = ${user.sub} AND check_out IS NULL
          ORDER BY check_in DESC
          LIMIT 1
        `;
      }

      if (!attendance) return err('Attendance record not found', 404);

      await sql`
        UPDATE breaks
        SET
          end_time = NOW(),
          duration_minutes = GREATEST(0, CEIL(EXTRACT(EPOCH FROM (NOW() - start_time)) / 60)::int)
        WHERE workspace_id = ${ws} AND attendance_id = ${attendance.id}
          AND end_time IS NULL
      `;

      const minutesResult = await sql`
        WITH break_summary AS (
          SELECT COALESCE(SUM(duration_minutes), 0) AS break_minutes
          FROM breaks
          WHERE workspace_id = ${ws} AND attendance_id = ${attendance.id}
        )
        SELECT
          GREATEST(
            FLOOR(EXTRACT(EPOCH FROM (NOW() - ${attendance.check_in})) / 60)::int
            - COALESCE((SELECT break_minutes FROM break_summary), 0),
            0
          ) AS total_minutes
      `;

      const minutes = minutesResult?.[0]?.total_minutes ?? 0;

      await sql`
        UPDATE attendance
        SET check_out = NOW(), total_minutes = ${minutes}, status = 'checked_out'
        WHERE id = ${attendance.id} AND workspace_id = ${ws}
      `;

      await sql`
        INSERT INTO employee_status(employee_id, current_status, current_app, last_activity, updated_at, workspace_id)
        VALUES(${user.sub}, 'checked_out', NULL, NOW(), NOW(), ${ws})
        ON CONFLICT (employee_id) DO UPDATE
        SET current_status = 'checked_out', current_app = NULL, last_activity = NOW(), updated_at = NOW()
      `;

      await emitSocketEvent('employee-status', employeeStatusPayload(user, 'checked_out', null), { toAdmins: true });
      await emitSocketEvent('employee-checked-out', employeeStatusPayload(user, 'checked_out', null), { toAdmins: true });
      await sendAttendanceWebhook({ event: 'attendance.check_out', user, attendanceId: attendance.id });
      return ok({ ok: true });
    }

    if (action === 'activity') {
      // No activity_events table exists; just bump employee_status's
      // last_activity / current_app so heartbeats still register.
      await sql`
        INSERT INTO employee_status(employee_id, current_status, current_app, last_activity, updated_at, workspace_id)
        VALUES(${user.sub}, 'working', ${appName ?? null}, NOW(), NOW(), ${ws})
        ON CONFLICT (employee_id) DO UPDATE
        SET current_app = ${appName ?? null}, last_activity = NOW(), updated_at = NOW()
      `;
      await emitSocketEvent('employee-activity-updated', employeeStatusPayload(user, 'working', appName), { toAdmins: true });
      return ok({ ok: true });
    }

    if (action === 'logout') {
      await sql`
        INSERT INTO employee_status(employee_id, current_status, current_app, last_activity, updated_at, workspace_id)
        VALUES(${user.sub}, 'offline', NULL, NOW(), NOW(), ${ws})
        ON CONFLICT (employee_id) DO UPDATE
        SET current_status = 'offline', current_app = NULL, last_activity = NOW(), updated_at = NOW()
      `;
      await emitSocketEvent('employee-status', employeeStatusPayload(user, 'offline', null), { toAdmins: true });
      await emitSocketEvent('employee-logged-out', employeeStatusPayload(user, 'offline', null), { toAdmins: true });
      return ok({ ok: true });
    }

    return err('Invalid action');
  } catch (e: any) {
    console.error('================ ERROR =================');
    console.error(e);
    console.error('MESSAGE:', e?.message);
    console.error('STACK:', e?.stack);
    console.error('========================================');

    return err(e?.message || 'Internal server error', 500);
  }
});

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  const role = normalizeRole(user.role);
  const { sub } = user;
  const { searchParams } = new URL(req.url);
  const date = searchParams.get('date') || new Date().toISOString().slice(0, 10);
  const limit = clampLimit(searchParams.get('limit'), 200, 500);
  const timelineRange = getTimelineWindowForDate(date, workspaceTimeZone());

  try {
    let rows;
    if (role === 'employee') {
      rows = await sql`
        SELECT a.*, p.full_name AS user_name
        FROM attendance a
        JOIN public.profiles p ON p.id = a.employee_id AND p.workspace_id = a.workspace_id
        WHERE a.workspace_id = ${wsId()}
          AND a.employee_id = ${sub}
          AND a.check_in < ${timelineRange.endIso}
          AND COALESCE(a.check_out, NOW()) > ${timelineRange.startIso}
        ORDER BY a.check_in DESC
        LIMIT ${limit}
      `;
    } else if (canMonitorAll(role)) {
      rows = await sql`
        SELECT a.*, p.full_name AS user_name
        FROM attendance a
        JOIN public.profiles p ON p.id = a.employee_id AND p.workspace_id = a.workspace_id
        WHERE a.workspace_id = ${wsId()}
          AND a.check_in < ${timelineRange.endIso}
          AND COALESCE(a.check_out, NOW()) > ${timelineRange.startIso}
        ORDER BY a.check_in DESC
        LIMIT ${limit}
      `;
    } else {
      return err('Forbidden', 403);
    }
    return ok(rows);
  } catch (e: any) {
    console.error('GET /api/sessions error:', e?.message || e);
    return err(e?.message || 'Internal server error', 500);
  }
});
