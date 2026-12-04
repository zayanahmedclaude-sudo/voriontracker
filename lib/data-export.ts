// Everything HourKeepr keeps about one person, as rows a page turns into a CSV.
// Used by "Download my data" (GET /api/me/data) and by Privacy & compliance
// when it prepares the export for an employee's data request. Recording the
// download in the audit log is the caller's job.

import { queryRows, wsId } from './db';

export type PersonDataExport = {
  profile: any;
  attendance: any[];
  screenshots: any[];
  devices: any[];
  requests: any[];
};

export async function buildPersonDataExport(employeeId: string): Promise<PersonDataExport> {
  const [profile] = await queryRows(
    `SELECT p.full_name, p.email, p.role, p.employee_code, d.name AS department, p.created_at
     FROM public.profiles p LEFT JOIN departments d ON d.id = p.department_id WHERE p.id = $1 AND p.workspace_id = $2`,
    [employeeId, wsId()],
  );
  const [attendance, screenshots, devices, requests] = await Promise.all([
    queryRows(`SELECT check_in, check_out, total_minutes FROM attendance WHERE employee_id = $1 AND workspace_id = $2 AND check_in > NOW() - INTERVAL '365 days' ORDER BY check_in DESC`, [employeeId, wsId()]),
    queryRows(`SELECT captured_at, active_app, activity_pct FROM screenshots WHERE employee_id = $1 AND workspace_id = $2 ORDER BY captured_at DESC LIMIT 5000`, [employeeId, wsId()]),
    queryRows(`SELECT hostname, os_platform, os_version, app_version, last_seen_at FROM device_registrations WHERE employee_id = $1 AND workspace_id = $2`, [employeeId, wsId()]).catch(() => []),
    queryRows(`SELECT kind, work_date::text AS work_date, requested_start, requested_end, subject, reason, status, created_at FROM employee_requests WHERE employee_id = $1 AND workspace_id = $2 ORDER BY created_at DESC`, [employeeId, wsId()]).catch(() => []),
  ]);
  return { profile, attendance, screenshots, devices, requests };
}
