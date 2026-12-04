// Agent enrollment codes (Phase 7.4, decision D12).
//
// Each workspace has one secret enrollment code that installers carry
// (`/ENROLL=<code>`). A device enrollment request with a valid code is filed
// in that workspace's approval queue; an admin still approves every device.
//
// A code is 16 characters from a 32-letter alphabet without 0/O/1/I
// (80 bits), shown as four groups of four: `K7QM-3FHT-WXZ9-PL2D`. Input is
// normalized (case, spaces, dashes) before hashing. Only the SHA-256 hash and
// the last four characters are stored; the plain code is returned once, when
// it is generated or rotated.
//
// Everything degrades to "not migrated" until
// migrations/20261214_agent_enrollment_codes.sql has run, and the enrollment
// route then behaves exactly as before.

import crypto from 'crypto';
import { queryRows } from './db';
import { currentWorkspaceId } from './tenant-context';
import { isMissingSchema } from './access';

export const DEFAULT_WORKSPACE_ID = '00000000-0000-0000-0000-000000000001';
export const ENROLLMENT_CODES_MIGRATION_NEEDED = 'Run migrations/20261214_agent_enrollment_codes.sql on the database first.';
export const ENROLL_CODE_HEADER = 'x-vorion-enroll-code';

/** No 0, O, 1 or I: easy to read aloud and type from a printout. 32 symbols = 5 bits each. */
export const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const CODE_LENGTH = 16;
export const CODE_GROUP = 4;
export const CODE_HINT_LENGTH = 4;

// ---------------------------------------------------------------- pure helpers

/** A new code, formatted `XXXX-XXXX-XXXX-XXXX`. */
export function generateEnrollmentCode() {
  const bytes = crypto.randomBytes(CODE_LENGTH);
  let raw = '';
  // 256 is a multiple of 32, so `b & 31` keeps every symbol equally likely.
  for (const b of bytes) raw += CODE_ALPHABET[b & 31];
  return formatEnrollmentCode(raw);
}

/** Upper case, without whitespace, dashes, underscores or dots. Doesn't validate. */
export function normalizeEnrollmentCode(input: unknown) {
  if (typeof input !== 'string') return '';
  return input.normalize('NFKC').toUpperCase().replace(/[\s\-_.‐-―]+/g, '');
}

/** The normalized code when it has the right shape, else null. */
export function parseEnrollmentCode(input: unknown): string | null {
  const code = normalizeEnrollmentCode(input);
  if (code.length !== CODE_LENGTH) return null;
  for (const ch of code) if (!CODE_ALPHABET.includes(ch)) return null;
  return code;
}

export function formatEnrollmentCode(normalized: string) {
  return normalized.match(new RegExp(`.{1,${CODE_GROUP}}`, 'g'))?.join('-') ?? '';
}

export const hashEnrollmentCode = (normalized: string) => crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
export const enrollmentCodeHint = (normalized: string) => normalized.slice(-CODE_HINT_LENGTH);

/** The code an enrollment request carries: body `enrollmentCode`, else the X-Vorion-Enroll-Code header. */
export function codeFromRequest(body: unknown, headerValue: string | null | undefined) {
  const fromBody = body && typeof body === 'object' ? (body as Record<string, unknown>).enrollmentCode : undefined;
  const raw = typeof fromBody === 'string' && fromBody.trim() ? fromBody : headerValue || '';
  return raw.trim().slice(0, 128);
}

export type EnrollmentDecision =
  | { ok: true; workspaceId: string; codeHint: string | null }
  | { ok: false; status: 403; error: string };

export const INVALID_CODE_MESSAGE = 'That enrollment code isn’t valid. Ask your admin for the current code.';
export const CODE_REQUIRED_MESSAGE = 'This company requires an enrollment code. Ask your admin for the current code and run setup again.';

/**
 * Who gets an enrollment request.
 * - not migrated: the default workspace, as before (the code is ignored);
 * - code given: it must resolve, else 403;
 * - no code: allowed while the default workspace doesn't require one.
 */
export function decideEnrollment(input: {
  migrated: boolean;
  code: string;
  resolvedWorkspaceId: string | null;
  codeRequired: boolean;
}): EnrollmentDecision {
  if (!input.migrated) return { ok: true, workspaceId: DEFAULT_WORKSPACE_ID, codeHint: null };
  if (input.code) {
    const parsed = parseEnrollmentCode(input.code);
    if (!parsed || !input.resolvedWorkspaceId) return { ok: false, status: 403, error: INVALID_CODE_MESSAGE };
    return { ok: true, workspaceId: input.resolvedWorkspaceId, codeHint: enrollmentCodeHint(parsed) };
  }
  if (input.codeRequired) return { ok: false, status: 403, error: CODE_REQUIRED_MESSAGE };
  return { ok: true, workspaceId: DEFAULT_WORKSPACE_ID, codeHint: null };
}

// ---------------------------------------------------------------- rate limit

export const ENROLL_RATE_LIMIT = 10;
type Window = { window: number; count: number };
const RL_KEY = Symbol.for('hourkeepr.enrollRateLimit');
function windows(): Map<string, Window> {
  const g = globalThis as any;
  if (!g[RL_KEY]) g[RL_KEY] = new Map<string, Window>();
  return g[RL_KEY];
}

/** Fixed one-minute window per client IP, in this process. Counts this call. */
export function checkEnrollRateLimit(ip: string, now = Date.now(), limit = ENROLL_RATE_LIMIT) {
  const map = windows();
  const window = Math.floor(now / 60_000);
  if (map.size > 10_000) for (const [k, w] of map) if (w.window < window) map.delete(k);
  const w = map.get(ip);
  const entry = w && w.window === window ? w : { window, count: 0 };
  entry.count += 1;
  map.set(ip, entry);
  const retryAfterSec = Math.max(1, Math.ceil(((window + 1) * 60_000 - now) / 1000));
  return { allowed: entry.count <= limit, retryAfterSec };
}

// ---------------------------------------------------------------- database

let migratedAt = 0;
let migrated = false;

/** Whether 20261214_agent_enrollment_codes.sql has run. A yes is kept; a no is rechecked after 30 s. */
export async function enrollmentCodesMigrated(): Promise<boolean> {
  if (migrated || Date.now() - migratedAt < 30_000) return migrated;
  const rows = await queryRows(
    `SELECT to_regclass('public.agent_enrollment_codes') IS NOT NULL AS codes,
            EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema = 'public' AND table_name = 'pending_device_enrollments'
                      AND column_name IN ('workspace_id', 'enrollment_code_hint')
                    HAVING count(*) = 2) AS cols`,
  );
  migrated = Boolean(rows[0]?.codes && rows[0]?.cols);
  migratedAt = Date.now();
  return migrated;
}

/** The workspace an enrollment code belongs to, or null (unknown, malformed or not migrated). */
export async function resolveEnrollmentCode(code: unknown): Promise<string | null> {
  const parsed = parseEnrollmentCode(code);
  if (!parsed) return null;
  try {
    const rows = await queryRows('SELECT workspace_id FROM agent_enrollment_codes WHERE code_hash = $1', [hashEnrollmentCode(parsed)]);
    return rows[0] ? String(rows[0].workspace_id) : null;
  } catch (e) {
    if (isMissingSchema(e)) return null;
    throw e;
  }
}

/** Whether requests without a code are refused for this workspace. */
export async function codeRequired(workspaceId = currentWorkspaceId()): Promise<boolean> {
  try {
    const rows = await queryRows('SELECT required FROM agent_enrollment_codes WHERE workspace_id = $1', [workspaceId]);
    return Boolean(rows[0]?.required);
  } catch (e) {
    if (isMissingSchema(e)) return false;
    throw e;
  }
}

export type EnrollmentState = {
  migrated: boolean;
  hasCode: boolean;
  hint: string | null;
  required: boolean;
  rotatedAt: string | null;
  rotatedBy: string | null;
};

export async function getEnrollmentState(workspaceId = currentWorkspaceId()): Promise<EnrollmentState> {
  const empty: EnrollmentState = { migrated: false, hasCode: false, hint: null, required: false, rotatedAt: null, rotatedBy: null };
  if (!(await enrollmentCodesMigrated())) return empty;
  const rows = await queryRows(
    `SELECT c.code_hint, c.required, c.rotated_at, p.full_name AS rotated_by_name
       FROM agent_enrollment_codes c
       LEFT JOIN public.profiles p ON p.id = c.rotated_by
      WHERE c.workspace_id = $1`,
    [workspaceId],
  );
  const r = rows[0];
  if (!r) return { ...empty, migrated: true };
  return {
    migrated: true,
    hasCode: true,
    hint: r.code_hint ? String(r.code_hint) : null,
    required: Boolean(r.required),
    rotatedAt: r.rotated_at ? new Date(r.rotated_at).toISOString() : null,
    rotatedBy: r.rotated_by_name ? String(r.rotated_by_name) : null,
  };
}

/**
 * Generates a new code for the workspace, replacing the old one. Returns the
 * plain code: this is the only time it exists outside the installer.
 * Devices already enrolled are unaffected; their token is separate.
 */
export async function rotateEnrollmentCode(workspaceId: string, by: string | null) {
  if (!(await enrollmentCodesMigrated())) throw new Error(ENROLLMENT_CODES_MIGRATION_NEEDED);
  // A 80-bit collision is practically impossible, but code_hash is UNIQUE, so retry once.
  for (let attempt = 0; ; attempt++) {
    const code = generateEnrollmentCode();
    const normalized = normalizeEnrollmentCode(code);
    try {
      const rows = await queryRows(
        `INSERT INTO agent_enrollment_codes (workspace_id, code_hash, code_hint, rotated_at, rotated_by)
         VALUES ($1, $2, $3, NOW(), $4)
         ON CONFLICT (workspace_id) DO UPDATE
           SET code_hash = EXCLUDED.code_hash, code_hint = EXCLUDED.code_hint,
               rotated_at = NOW(), rotated_by = EXCLUDED.rotated_by
         RETURNING rotated_at`,
        [workspaceId, hashEnrollmentCode(normalized), enrollmentCodeHint(normalized), by],
      );
      return { code, hint: enrollmentCodeHint(normalized), rotatedAt: new Date(rows[0].rotated_at).toISOString() };
    } catch (e: any) {
      if (e?.code === '23505' && attempt < 2) continue;
      throw e;
    }
  }
}

/** Turns "require a code" on or off. Needs a code to exist first, or nothing could enroll. */
export async function setCodeRequired(workspaceId: string, required: boolean): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!(await enrollmentCodesMigrated())) return { ok: false, error: ENROLLMENT_CODES_MIGRATION_NEEDED };
  const rows = await queryRows('UPDATE agent_enrollment_codes SET required = $2 WHERE workspace_id = $1 RETURNING workspace_id', [workspaceId, required]);
  if (!rows.length && required) return { ok: false, error: 'Generate an enrollment code first.' };
  return { ok: true };
}
