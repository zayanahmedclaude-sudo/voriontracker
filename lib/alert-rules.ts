// Incident alert rules (Incidents → Alert rules). Each rule switches the admin
// notifications for some security event types: the live socket alert to the
// admins room, the Slack / Teams / webhook integrations and the developer
// webhook "incident.opened". Events, device alerts and incidents are always
// recorded; a rule only decides whether admins are told.
//
// Table alert_rules comes from migrations/20261212_insights.sql. A missing row
// means the rule is on, and before the migration every rule counts as on.

import { sql, wsId } from './db';
import { isMissingSchema } from './access';
import { workspaceTimeZone } from './shifts';
import { notifyIntegrations } from './integrations';
import { emitWorkspaceEvent } from './webhooks';
import { incidentKey } from './incidents';

export type AlertRule = { key: string; label: string; description: string; eventTypes: readonly string[] };

// Keys are stored in alert_rules.rule_key: keep them stable.
export const RULES: readonly AlertRule[] = [
  { key: 'usb_connected', label: 'USB connected', description: 'A USB storage device is plugged in.', eventTypes: ['usb_device_connected'] },
  { key: 'network_drive', label: 'Network drive connected', description: 'A computer maps a network drive.', eventTypes: ['network_drive_connected'] },
  { key: 'usb_mass_write', label: 'USB mass write', description: 'A large amount of data is written to a USB device.', eventTypes: ['usb_mass_write'] },
  { key: 'mass_copy_usb', label: 'Mass copy to USB', description: 'Many files are copied to a USB device in a short time.', eventTypes: ['mass_copy_to_usb_detected'] },
  { key: 'screenshots_stopped', label: 'Screenshots stopped', description: 'Someone is checked in but no screenshot has arrived for a while.', eventTypes: ['screenshots_missing'] },
  { key: 'screenshot_upload_failing', label: 'Screenshot uploads failing', description: 'Screenshots are captured but can’t be uploaded.', eventTypes: ['screenshot_upload_blocked'] },
  { key: 'clock_wrong', label: 'Computer clock wrong', description: 'A computer’s clock is more than 5 minutes off.', eventTypes: ['clock_tampering'] },
  { key: 'device_credential_rejected', label: 'Device credential rejected', description: 'A computer sends a credential the server doesn’t accept.', eventTypes: ['device_enrollment_invalid'] },
  { key: 'device_not_assigned', label: 'Device not assigned', description: 'Screenshots arrive from a computer that isn’t assigned to anyone.', eventTypes: ['device_unassigned'] },
];

const RULE_BY_EVENT = new Map<string, AlertRule>(RULES.flatMap((r) => r.eventTypes.map((t) => [t, r] as [string, AlertRule])));
export const ruleForEvent = (eventType: string) => RULE_BY_EVENT.get(eventType) || null;
export const isRuleKey = (key: string) => RULES.some((r) => r.key === key);

const CACHE_MS = 30_000;
// Per workspace: each company switches its own rules.
const cacheByWorkspace = new Map<string, { at: number; migrated: boolean; off: Set<string> }>();

export function invalidateAlertRules() { cacheByWorkspace.delete(wsId()); }

/** Every rule with its on/off state. `migrated` is false until 20261212_insights.sql is applied (then all are on). */
export async function getAlertRules(): Promise<{ migrated: boolean; rules: Array<{ key: string; label: string; description: string; enabled: boolean }> }> {
  const ws = wsId();
  let cache = cacheByWorkspace.get(ws) || null;
  if (!cache || Date.now() - cache.at > CACHE_MS) {
    let migrated = true;
    const off = new Set<string>();
    try {
      const rows = await sql`SELECT rule_key, enabled FROM alert_rules WHERE workspace_id = ${ws}`;
      for (const r of rows || []) if (r.enabled === false) off.add(String(r.rule_key));
    } catch (e) {
      if (isMissingSchema(e)) migrated = false;
      else console.warn('[alert-rules] read failed, treating all rules as on:', (e as Error)?.message || e);
    }
    cache = { at: Date.now(), migrated, off };
    cacheByWorkspace.set(ws, cache);
  }
  const { migrated, off } = cache;
  return { migrated, rules: RULES.map((r) => ({ key: r.key, label: r.label, description: r.description, enabled: !off.has(r.key) })) };
}

/** False only when the event type belongs to a rule an admin switched off. Never throws. */
export async function isRuleEnabled(eventType: string): Promise<boolean> {
  const rule = ruleForEvent(eventType);
  if (!rule) return true;
  try {
    const { rules } = await getAlertRules();
    return rules.find((r) => r.key === rule.key)?.enabled !== false;
  } catch {
    return true;
  }
}

/**
 * Called right after a security event of an incident type was recorded (its
 * security_events row already inserted). When it is the first event of its
 * incident (same type, person or computer and workspace day, like
 * lib/incidents.ts incidentKey) and the rule is on, tells the Slack / Teams /
 * webhook integrations and the developer webhooks that an incident opened.
 * Fire-and-forget: never throws and never delays the caller.
 */
export function announceIncidentIfNew(input: {
  eventType: string;
  employeeId?: string | null;
  employeeName?: string | null;
  computerName?: string | null;
  createdAt?: string | Date | null;
}) {
  const rule = ruleForEvent(input.eventType);
  if (!rule) return;
  void (async () => {
    try {
      if (!(await isRuleEnabled(input.eventType))) return;
      const at = input.createdAt ? new Date(input.createdAt) : new Date();
      const createdAt = Number.isNaN(at.getTime()) ? new Date().toISOString() : at.toISOString();
      const tz = workspaceTimeZone();
      const employeeId = input.employeeId || null;
      const computerName = input.computerName || null;
      const [row] = await sql`
        SELECT COUNT(*)::int AS n FROM security_events
        WHERE type = ${input.eventType}
          AND workspace_id = ${wsId()}
          AND (created_at AT TIME ZONE ${tz})::date = (${createdAt}::timestamptz AT TIME ZONE ${tz})::date
          AND (
            (${employeeId}::text IS NOT NULL AND employee_id::text = ${employeeId}::text)
            OR (${employeeId}::text IS NULL AND employee_id IS NULL AND computer_name IS NOT DISTINCT FROM ${computerName}::text)
          )
      `;
      // The event that triggered this is already stored, so a new incident has exactly one.
      if (Number(row?.n || 0) > 1) return;
      const who = input.employeeName?.trim() || (employeeId ? 'An employee' : 'A device');
      const where = computerName ? ` on ${computerName}` : '';
      notifyIntegrations('incident.opened', `New incident: ${rule.label} · ${who}${where}. Review it in HourKeepr → Incidents.`);
      emitWorkspaceEvent('incident.opened', {
        incidentKey: incidentKey({ eventType: input.eventType, employeeId, computerName, createdAt }),
        eventType: input.eventType,
        rule: rule.key,
        title: rule.label,
        employeeId,
        employeeName: input.employeeName || null,
        computerName,
        openedAt: createdAt,
      }, wsId());
    } catch (e) {
      console.warn('[alert-rules] incident notification skipped:', (e as Error)?.message || e);
    }
  })();
}
