// Shared incident grouping (Incidents page and the Briefing's "Open risks").
// An incident is security events with the same type, person or computer and
// business day; /api/incidents stores reviewer decisions by this key.

import { workspaceTimeZone } from '@/lib/shifts';

export const INCIDENT_EVENT_TYPES = [
  'usb_device_connected', 'network_drive_connected', 'usb_mass_write', 'mass_copy_to_usb_detected',
  'screenshots_missing', 'screenshot_upload_blocked', 'clock_tampering', 'device_enrollment_invalid', 'device_unassigned',
] as const;

export type IncidentEvent = { employeeId?: string | null; computerName?: string | null; eventType: string; createdAt: string };
export type IncidentStatusRow = { incident_key: string; status: string; snoozed_until?: string | null };

const day = (iso: string) => new Intl.DateTimeFormat('en-CA', { timeZone: workspaceTimeZone(), year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));

export const incidentKey = (e: IncidentEvent) => `${e.eventType}:${e.employeeId || e.computerName || 'unknown'}:${day(e.createdAt)}`;

/** A snooze that has run out counts as open again. */
export function incidentStatus(row: IncidentStatusRow | undefined, now = Date.now()) {
  const status = row?.status || 'open';
  if (status === 'snoozed' && row?.snoozed_until && new Date(row.snoozed_until).getTime() < now) return 'open';
  return status;
}

export function countOpenIncidents(events: IncidentEvent[], rows: IncidentStatusRow[]) {
  const known = new Set<string>(INCIDENT_EVENT_TYPES);
  const byKey = new Map(rows.map((r) => [r.incident_key, r]));
  const keys = new Set(events.filter((e) => known.has(e.eventType)).map(incidentKey));
  return [...keys].filter((k) => incidentStatus(byKey.get(k)) === 'open').length;
}
