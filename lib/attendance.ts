// Attendance helpers shared by the sessions route and the background jobs.

import { sql } from './db';
import { getAutoCheckoutCutoffForTimestamp } from './shifts';

/**
 * Close a person's open sessions whose automatic check-out time has passed
 * (one hour after the report day of the shift they started in, in the
 * workspace zone in force on that day). Returns how many were closed.
 */
export async function reconcileAutomaticCheckout(employeeId: string) {
  const openRows = await sql`
    SELECT id, check_in
    FROM attendance
    WHERE employee_id = ${employeeId}
      AND check_out IS NULL
    ORDER BY check_in ASC
  `;

  let closedCount = 0;
  const now = Date.now();
  for (const row of openRows || []) {
    const cutoff = getAutoCheckoutCutoffForTimestamp(row.check_in);
    const checkIn = new Date(row.check_in);
    if (cutoff.getTime() > now || cutoff.getTime() <= checkIn.getTime()) continue;

    await sql`
      UPDATE breaks
      SET end_time = ${cutoff},
          duration_minutes = GREATEST(
            0,
            CEIL(EXTRACT(EPOCH FROM (${cutoff}::timestamptz - start_time)) / 60)::int
          )
      WHERE attendance_id = ${row.id}
        AND end_time IS NULL
    `;
    const breakResult = await sql`
      SELECT COALESCE(SUM(duration_minutes), 0) AS break_minutes
      FROM breaks
      WHERE attendance_id = ${row.id}
    `;
    const breakMinutes = Number(breakResult?.[0]?.break_minutes || 0);
    await sql`
      UPDATE attendance
      SET check_out = ${cutoff},
          total_minutes = GREATEST(
            0,
            FLOOR(EXTRACT(EPOCH FROM (${cutoff}::timestamptz - check_in)) / 60)::int
            - ${breakMinutes}
          ),
          status = 'checked_out'
      WHERE id = ${row.id}
        AND check_out IS NULL
    `;
    closedCount += 1;
  }

  if (closedCount > 0) {
    await sql`
      INSERT INTO employee_status(employee_id, current_status, current_app, last_activity, updated_at)
      VALUES(${employeeId}, 'checked_out', NULL, NOW(), NOW())
      ON CONFLICT (employee_id) DO UPDATE
      SET current_status = 'checked_out', current_app = NULL, last_activity = NOW(), updated_at = NOW()
    `;
  }
  return closedCount;
}

/** Everyone with an open session: close the ones past their cutoff. */
export async function reconcileAllAutomaticCheckouts() {
  const open = await sql`SELECT DISTINCT employee_id::text AS id FROM attendance WHERE check_out IS NULL`;
  let closed = 0;
  for (const r of open || []) closed += await reconcileAutomaticCheckout(r.id);
  return closed;
}
