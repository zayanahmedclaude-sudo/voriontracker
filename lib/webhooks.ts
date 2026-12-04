// Outgoing developer webhooks (Developers & API, Phase 6).
//
// emitWorkspaceEvent() queues one webhook_deliveries row per active webhook
// that subscribes to the event, then sends them right away without making the
// caller wait. deliverDueWebhooks() runs from the minute worker
// (lib/workforce-jobs.ts) and retries what failed.
//
// Each POST is signed:  X-HourKeepr-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, `${t}.${rawBody}`)>
// Retries after a failure: 1 min, 5 min, 30 min, 2 h, 6 h, 24 h, then the delivery is marked failed.
// URLs must be https and resolve only to public addresses; this is checked when
// a webhook is saved and again on every send (the socket connects only to an
// address that passed the check, so DNS can't be switched in between).
//
// The exported names WEBHOOK_EVENTS, WebhookEvent, emitWorkspaceEvent and
// deliverDueWebhooks are a contract other routes call; keep them.

import crypto from 'crypto';
import dns from 'dns';
import https from 'https';
import net from 'net';
import { queryRows } from './db';
import { isMissingSchema } from './access';
import { decryptSecret, encryptSecret } from './totp';
import { randomBase62 } from './api-keys';

export const WEBHOOK_EVENTS = [
  'request.approved',
  'request.denied',
  'incident.opened',
  'shift.late',
  'screenshot.flagged',
  'integrity.flagged',
  'test.ping',
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

/** Plain-language labels for the Add webhook dialog. */
export const WEBHOOK_EVENT_LABELS: Record<WebhookEvent, string> = {
  'request.approved': 'A timesheet, leave or swap request is approved',
  'request.denied': 'A timesheet, leave or swap request is not approved',
  'incident.opened': 'A security incident is opened',
  'shift.late': 'Someone starts their shift late (same rule as Schedule’s “Late”)',
  'screenshot.flagged': 'A screenshot is flagged for review',
  'integrity.flagged': 'Activity is flagged by the integrity check',
  'test.ping': 'Test events (Send test event)',
};

export const WEBHOOKS_MIGRATION_NEEDED = 'Run migrations/20261212_insights.sql on the database first.';
export const WEBHOOK_USER_AGENT = 'HourKeepr-Webhooks/1';
export const WEBHOOK_TIMEOUT_MS = 10_000;
/** Minutes to wait after the 1st, 2nd, … failed attempt. After the last one the delivery fails. */
export const RETRY_BACKOFF_MIN = [1, 5, 30, 120, 360, 1440] as const;
const CLAIM_BATCH = 50;
const SEND_CONCURRENCY = 8;

// Phase 7.1: the workspace of the running request/job (tenant context). Dynamic
// import keeps this module free of a static cycle; the async callers below run
// inside the request's context, which AsyncLocalStorage carries into them.
const defaultWorkspace = async () => (await import('./tenant-context')).currentWorkspaceId();

// ---------------------------------------------------------------- signing

export function signatureHeader(secret: string, rawBody: string, t = Math.floor(Date.now() / 1000)) {
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`, 'utf8').digest('hex');
  return `t=${t},v1=${v1}`;
}

/** What a receiver does (also used by tests): true when the header matches and is at most `toleranceSec` old. */
export function verifySignatureHeader(secret: string, rawBody: string, header: string, toleranceSec = 300, nowSec = Math.floor(Date.now() / 1000)) {
  const parts: Record<string, string> = {};
  for (const p of String(header || '').split(',')) {
    const i = p.indexOf('=');
    if (i > 0) parts[p.slice(0, i).trim()] = p.slice(i + 1).trim();
  }
  const t = Number(parts.t);
  if (!Number.isInteger(t) || !/^[0-9a-f]{64}$/i.test(parts.v1 || '') || Math.abs(nowSec - t) > toleranceSec) return false;
  const expected = Buffer.from(signatureHeader(secret, rawBody, t).split('v1=')[1], 'hex');
  const given = Buffer.from(parts.v1, 'hex');
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

/** Delay before the next try after `attempts` failed attempts, or null when the delivery should fail. */
export function retryDelayMs(attempts: number): number | null {
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > RETRY_BACKOFF_MIN.length) return null;
  return RETRY_BACKOFF_MIN[attempts - 1] * 60_000;
}

// ---------------------------------------------------------------- secrets

export const newWebhookSecret = () => `whsec_${randomBase62(32)}`;

/** Encrypted with the MFA helper (lib/totp.ts, AES-256-GCM) when MFA_ENCRYPTION_KEY is set; plain otherwise. */
export function storeSecret(plain: string) {
  return process.env.MFA_ENCRYPTION_KEY ? encryptSecret(plain) : plain;
}
export function readSecret(stored: string) {
  return String(stored || '').startsWith('v1:') ? decryptSecret(stored) : String(stored || '');
}
export const secretsEncrypted = () => Boolean(process.env.MFA_ENCRYPTION_KEY);
export function secretHint(stored: string) {
  try { return readSecret(stored).slice(-4); } catch { return '????'; }
}

// ---------------------------------------------------------------- URL safety (SSRF)

/** True for loopback, private, link-local, CGNAT, multicast, reserved and documentation addresses (v4 and v6), and for non-IPs. */
export function isPrivateAddress(ip: string): boolean {
  const addr = String(ip || '').trim().replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  const kind = net.isIP(addr);
  if (kind === 4) {
    const [a, b, c] = addr.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 192 && b === 0 && (c === 0 || c === 2))
      || (a === 198 && (b === 18 || b === 19))
      || (a === 198 && b === 51 && c === 100)
      || (a === 203 && b === 0 && c === 113);
  }
  if (kind === 6) {
    if (addr === '::' || addr === '::1') return true;
    // IPv4-mapped / NAT64 forms carry a v4 address in the last 32 bits.
    const dotted = /^(?:::ffff:(?:0:)?|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/.exec(addr);
    if (dotted) return isPrivateAddress(dotted[1]);
    const hex = /^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(addr);
    if (hex) {
      const hi = parseInt(hex[1], 16), lo = parseInt(hex[2], 16);
      return isPrivateAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    const first = addr.startsWith('::') ? 0 : parseInt(addr.split(':')[0], 16);
    return first === 0                     // ::/16 reserved (IPv4-compatible etc.)
      || (first & 0xfe00) === 0xfc00       // fc00::/7 unique local
      || (first & 0xffc0) === 0xfe80       // fe80::/10 link-local
      || (first & 0xffc0) === 0xfec0       // fec0::/10 site-local (deprecated)
      || (first & 0xff00) === 0xff00       // multicast
      || first === 0x100                   // 100::/64 discard
      || addr.startsWith('2001:db8:');     // documentation
  }
  return true; // not an IP address: refuse
}

const BLOCKED_HOST = /(^|\.)(localhost|local|internal|localdomain|home\.arpa)$/i;

type Lookup = (host: string) => Promise<Array<{ address: string; family: number }>>;
const defaultLookup: Lookup = (host) => dns.promises.lookup(host, { all: true, verbatim: true });

/**
 * Checks a webhook URL and returns it normalised. Throws an Error with a readable
 * message when it isn't https, has a user:password, or any address it resolves to is private.
 */
export async function validateDeliveryUrl(raw: string, lookup: Lookup = defaultLookup): Promise<string> {
  const text = String(raw || '').trim();
  if (text.length > 2000) throw new Error('That URL is too long');
  let url: URL;
  try { url = new URL(text); } catch { throw new Error('Enter the full URL, starting with https://'); }
  if (url.protocol !== 'https:') throw new Error('Webhook URLs must start with https://');
  if (url.username || url.password) throw new Error('Remove the user name and password from the URL');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host || BLOCKED_HOST.test(host)) throw new Error('That address points inside a private network');
  if (net.isIP(host)) {
    if (isPrivateAddress(host)) throw new Error('That address points inside a private network');
    return url.toString();
  }
  let addrs: Array<{ address: string }>;
  try { addrs = await lookup(host); } catch { throw new Error(`We couldn’t find ${host}. Check the URL.`); }
  if (!addrs.length) throw new Error(`We couldn’t find ${host}. Check the URL.`);
  if (addrs.some((a) => isPrivateAddress(a.address))) throw new Error('That address points inside a private network');
  return url.toString();
}

/** dns.lookup for https.request that refuses private addresses, so we only connect to an address that was checked. */
function guardedLookup(hostname: string, options: any, callback: (...args: any[]) => void) {
  dns.lookup(hostname, { all: true, verbatim: true }, (error, addrs) => {
    if (error) return callback(error);
    const list = (addrs as unknown as dns.LookupAddress[]) || [];
    if (!list.length || list.some((a) => isPrivateAddress(a.address))) {
      return callback(Object.assign(new Error('Refused: the host resolves to a private address'), { code: 'EPRIVATE' }));
    }
    if (options?.all) return callback(null, list);
    return callback(null, list[0].address, list[0].family);
  });
}

// ---------------------------------------------------------------- sending

export type SendResult = { ok: boolean; status: number | null; ms: number; error: string | null };

async function postSigned(url: string, secret: string, event: string, deliveryId: string, payload: unknown): Promise<SendResult> {
  const started = Date.now();
  const done = (status: number | null, error: string | null): SendResult => ({
    ok: status !== null && status >= 200 && status < 300, status, ms: Date.now() - started, error: error ? error.slice(0, 500) : null,
  });
  let target: URL;
  try { target = new URL(await validateDeliveryUrl(url)); } catch (e) { return done(null, (e as Error).message); }
  const rawBody = JSON.stringify(payload);
  const signature = signatureHeader(secret, rawBody);
  const headers = {
    'Content-Type': 'application/json',
    'Content-Length': String(Buffer.byteLength(rawBody)),
    'User-Agent': WEBHOOK_USER_AGENT,
    'X-HourKeepr-Event': event,
    'X-HourKeepr-Delivery': deliveryId,
    'X-HourKeepr-Signature': signature,
    // Legacy names from before the rename, so receivers built against them keep working.
    'X-Shiftora-Event': event,
    'X-Shiftora-Delivery': deliveryId,
    'X-Shiftora-Signature': signature,
  };
  return new Promise<SendResult>((resolve) => {
    let settled = false;
    const finish = (r: SendResult) => { if (!settled) { settled = true; clearTimeout(timer); resolve(r); } };
    // Redirects are not followed (a 3xx counts as a failure).
    const req = https.request(target, { method: 'POST', headers, lookup: guardedLookup as any, timeout: WEBHOOK_TIMEOUT_MS }, (res) => {
      const status = res.statusCode || 0;
      let snippet = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { if (snippet.length < 300) snippet += chunk; });
      res.on('end', () => finish(done(status, status >= 200 && status < 300 ? null : `HTTP ${status}${snippet ? `: ${snippet.slice(0, 300)}` : ''}`)));
      res.on('error', () => finish(done(status, `HTTP ${status}`)));
    });
    // One deadline for DNS, connect, TLS and the response.
    const timer = setTimeout(() => { req.destroy(); finish(done(null, `Timed out after ${WEBHOOK_TIMEOUT_MS / 1000} s`)); }, WEBHOOK_TIMEOUT_MS);
    req.on('timeout', () => { req.destroy(); finish(done(null, `Timed out after ${WEBHOOK_TIMEOUT_MS / 1000} s`)); });
    req.on('error', (e) => finish(done(null, e.message || 'Connection failed')));
    req.end(rawBody);
  });
}

type Claimed = { id: string; workspace_id: string; webhook_id: string; event: string; payload: any; attempts: number };

/** Claims due pending rows (optionally only `ids`) so concurrent workers never send the same one twice. */
async function claim(now: Date, ids?: string[]): Promise<Claimed[]> {
  return queryRows(
    `UPDATE webhook_deliveries d SET next_attempt_at = NOW() + INTERVAL '2 minutes'
      WHERE d.id IN (
        SELECT id FROM webhook_deliveries
         WHERE status = 'pending' AND next_attempt_at <= $1 ${ids ? 'AND id = ANY($2::uuid[])' : ''}
         ORDER BY next_attempt_at LIMIT ${CLAIM_BATCH}
         FOR UPDATE SKIP LOCKED)
      RETURNING d.id::text, d.workspace_id::text, d.webhook_id::text, d.event, d.payload, d.attempts`,
    ids ? [now, ids] : [now],
  );
}

/** Sends one claimed delivery and records the outcome. `noRetry` fails it on the first error (test pings). */
async function sendClaimed(d: Claimed, noRetry = false): Promise<SendResult> {
  const [hook] = await queryRows(`SELECT url, secret, active FROM webhooks WHERE id = $1 AND workspace_id = $2`, [d.webhook_id, d.workspace_id]);
  const usable = !!hook && (hook.active || d.event === 'test.ping');
  let result: SendResult;
  if (!hook) result = { ok: false, status: null, ms: 0, error: 'The webhook was deleted' };
  else if (!usable) result = { ok: false, status: null, ms: 0, error: 'The webhook is turned off' };
  else {
    let secret = '';
    try { secret = readSecret(hook.secret); } catch { secret = ''; }
    result = secret
      ? await postSigned(hook.url, secret, d.event, d.id, d.payload)
      : { ok: false, status: null, ms: 0, error: 'The signing secret can’t be read (was MFA_ENCRYPTION_KEY changed?). Rotate the secret.' };
  }
  const attempts = Number(d.attempts || 0) + 1;
  const delay = result.ok || noRetry || !usable ? null : retryDelayMs(attempts);
  const status = result.ok ? 'delivered' : delay === null ? 'failed' : 'pending';
  await queryRows(
    `UPDATE webhook_deliveries SET attempts = $2, response_status = $3, response_ms = $4, error = $5, status = $6,
            delivered_at = CASE WHEN $6 = 'delivered' THEN NOW() ELSE delivered_at END,
            next_attempt_at = CASE WHEN $7::bigint IS NULL THEN next_attempt_at ELSE NOW() + ($7::bigint * INTERVAL '1 millisecond') END
      WHERE id = $1 AND workspace_id = $8`,
    [d.id, attempts, result.status, result.ms, result.error, status, delay, d.workspace_id],
  );
  return result;
}

async function sendAll(rows: Claimed[]) {
  let sent = 0, failed = 0;
  for (let i = 0; i < rows.length; i += SEND_CONCURRENCY) {
    const results = await Promise.all(rows.slice(i, i + SEND_CONCURRENCY).map((d) => sendClaimed(d).catch((e): SendResult => {
      console.warn('[webhooks] send failed:', (e as Error)?.message || e);
      return { ok: false, status: null, ms: 0, error: null };
    })));
    for (const r of results) if (r.ok) sent++; else failed++;
  }
  return { sent, failed };
}

/**
 * Queue `event` for every active webhook in the workspace that subscribes to
 * it. Fire-and-forget: never throws and never delays the caller. Does nothing
 * before migrations/20261212_insights.sql is applied.
 */
export function emitWorkspaceEvent(event: WebhookEvent, data: Record<string, unknown>, workspaceId?: string): void {
  void (async () => {
    try {
      const ws = workspaceId || (await defaultWorkspace());
      const rows = await queryRows(
        `WITH hooks AS (
           SELECT w.id, w.workspace_id, gen_random_uuid() AS did FROM webhooks w
            WHERE w.workspace_id = $1 AND w.active AND $2::text = ANY(w.events)
         )
         INSERT INTO webhook_deliveries (id, workspace_id, webhook_id, event, payload)
         SELECT did, workspace_id, id, $2::text,
                jsonb_build_object('id', did, 'event', $2::text, 'createdAt', $3::text, 'workspaceId', workspace_id, 'data', $4::jsonb)
           FROM hooks
         RETURNING id::text`,
        [ws, event, new Date().toISOString(), JSON.stringify(data ?? {})],
      );
      if (!rows.length) return;
      // Send now for low latency; the minute worker retries whatever fails.
      await sendAll(await claim(new Date(), rows.map((r: any) => r.id)));
    } catch (e) {
      if (!isMissingSchema(e)) console.warn(`[webhooks] ${event} not queued:`, (e as Error)?.message || e);
    }
  })().catch(() => undefined);
}

/** Called by the background worker every minute: send due deliveries, with retries and backoff. */
export async function deliverDueWebhooks(now = new Date()): Promise<{ sent: number; failed: number }> {
  const total = { sent: 0, failed: 0 };
  // A few batches per run at most, so one slow minute can't run on forever.
  for (let i = 0; i < 4; i++) {
    const rows = await claim(now);
    if (!rows.length) break;
    const r = await sendAll(rows);
    total.sent += r.sent;
    total.failed += r.failed;
    if (rows.length < CLAIM_BATCH) break;
  }
  return total;
}

/** "Retry" in the delivery log: make the delivery due now and send it. Null when not found (or already delivered). */
export async function retryDelivery(id: string, workspaceId: string): Promise<SendResult | null> {
  const rows = await queryRows(
    `UPDATE webhook_deliveries SET status = 'pending', next_attempt_at = NOW()
      WHERE id::text = $1 AND workspace_id = $2 AND status <> 'delivered' RETURNING id::text`,
    [id, workspaceId],
  );
  if (!rows.length) return null;
  const [claimed] = await claim(new Date(Date.now() + 1000), [rows[0].id]);
  if (!claimed) return { ok: false, status: null, ms: 0, error: 'It is being sent right now' };
  return sendClaimed(claimed);
}

/** "Send test event": a test.ping delivery, sent now and not retried. Null when the webhook isn't found. */
export async function sendTestPing(webhookId: string, workspaceId: string, by: { id: string; name: string | null }): Promise<SendResult | null> {
  const rows = await queryRows(
    `WITH hook AS (SELECT id, workspace_id, gen_random_uuid() AS did FROM webhooks WHERE id::text = $1 AND workspace_id = $2)
     INSERT INTO webhook_deliveries (id, workspace_id, webhook_id, event, payload)
     SELECT did, workspace_id, id, 'test.ping',
            jsonb_build_object('id', did, 'event', 'test.ping', 'createdAt', $3::text, 'workspaceId', workspace_id, 'data', $4::jsonb)
       FROM hook
     RETURNING id::text`,
    [webhookId, workspaceId, new Date().toISOString(), JSON.stringify({ message: 'Test event from HourKeepr', sentBy: by })],
  );
  if (!rows.length) return null;
  const [claimed] = await claim(new Date(Date.now() + 1000), [rows[0].id]);
  if (!claimed) return { ok: false, status: null, ms: 0, error: 'Couldn’t send the test event' };
  return sendClaimed(claimed, true);
}

// ---------------------------------------------------------------- event helpers (called from routes; never throw)

/** request.approved / request.denied, from the Timesheets decision (app/api/requests PATCH). */
export function emitRequestDecision(r: { id: unknown; kind: unknown; employee_id: unknown; work_date?: unknown }, status: unknown, by: { sub: string; name?: string | null }) {
  if (status !== 'approved' && status !== 'denied') return;
  // Privacy requests (data export / erasure) are not sent out.
  if (r?.kind === 'data_export' || r?.kind === 'data_erasure') return;
  void (async () => {
    try {
      const [p] = await queryRows(`SELECT COALESCE(full_name, email) AS name FROM public.profiles WHERE id = $1 AND workspace_id = $2`, [r.employee_id, await defaultWorkspace()]);
      emitWorkspaceEvent(status === 'approved' ? 'request.approved' : 'request.denied', {
        requestId: String(r.id), kind: r.kind,
        employee: { id: String(r.employee_id), name: p?.name ?? null },
        workDate: r.work_date ? String(r.work_date).slice(0, 10) : null,
        decidedBy: { id: by.sub, name: by.name ?? null }, decidedAt: new Date().toISOString(),
      });
    } catch (e) {
      console.warn('[webhooks] request decision event skipped:', (e as Error)?.message || e);
    }
  })().catch(() => undefined);
}

/**
 * shift.late: called when a work session starts (app/api/sessions POST action=start).
 * Sent once per person per shift date: only when this is the person's first
 * session of that shift and it started more than 5 minutes after the shift
 * start. Excused days, days off and leave are skipped.
 */
export function checkShiftLate(employeeId: string, attendanceId: unknown, checkInAt: unknown) {
  void (async () => {
    try {
      const ws = await defaultWorkspace();
      // Cheap exit (and nothing at all before the migration): nobody listens.
      const [listening] = await queryRows(`SELECT 1 FROM webhooks WHERE workspace_id = $1 AND active AND 'shift.late' = ANY(events) LIMIT 1`, [ws]);
      if (!listening) return;
      const at = checkInAt instanceof Date ? checkInAt : new Date(String(checkInAt));
      if (Number.isNaN(at.getTime())) return;
      const [{ effectiveShifts, LATE_GRACE_MIN }, { addDays, currentShiftDate }] = await Promise.all([import('./workforce'), import('./shifts')]);
      const today = currentShiftDate(at);
      const dates = [addDays(today, -1), today, addDays(today, 1)];
      const { shifts } = await effectiveShifts([employeeId], dates);
      let best: { date: string; start: number; zone: string } | null = null;
      for (const d of dates) {
        const s = shifts.get(employeeId)?.get(d);
        if (!s || s.kind !== 'shift' || !s.startUtc || !s.endUtc || s.excused) continue;
        const start = new Date(s.startUtc).getTime(), end = new Date(s.endUtc).getTime();
        // The shift this session belongs to: it has started (or starts within 3 h) and hasn't ended.
        if (at.getTime() < start - 3 * 3600_000 || at.getTime() >= end) continue;
        if (!best || Math.abs(at.getTime() - start) < Math.abs(at.getTime() - best.start)) best = { date: d, start, zone: s.timeZone };
      }
      if (!best) return;
      const minutesLate = Math.round((at.getTime() - best.start) / 60_000);
      // Same grace as the app's own "Late" status, so the webhook and Schedule always agree.
      if (minutesLate <= LATE_GRACE_MIN) return;
      // Deterministic once per shift: no earlier session in this shift's window.
      const [earlier] = await queryRows(
        `SELECT 1 FROM attendance WHERE employee_id = $1 AND id::text <> $2 AND check_in >= $3 AND check_in <= $4 AND workspace_id = $5 LIMIT 1`,
        [employeeId, String(attendanceId), new Date(best.start - 3 * 3600_000).toISOString(), at.toISOString(), ws],
      );
      if (earlier) return;
      const [p] = await queryRows(`SELECT COALESCE(full_name, email) AS name FROM public.profiles WHERE id = $1 AND workspace_id = $2`, [employeeId, ws]);
      emitWorkspaceEvent('shift.late', {
        employee: { id: employeeId, name: p?.name ?? null },
        shiftDate: best.date, shiftStart: new Date(best.start).toISOString(), shiftTimeZone: best.zone,
        firstActivityAt: at.toISOString(), minutesLate,
      }, ws);
    } catch (e) {
      if (!isMissingSchema(e)) console.warn('[webhooks] shift.late check skipped:', (e as Error)?.message || e);
    }
  })().catch(() => undefined);
}
