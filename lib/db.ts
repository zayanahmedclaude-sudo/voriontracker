// lib/db.ts
import { Pool, PoolClient } from 'pg';
import type { Role, ShiftType } from './roles';
import { boundWorkspaceId, currentWorkspaceId } from './tenant-context';

/**
 * Phase 7.1: the caller's workspace, for explicit tenant filters and inserts:
 *   sql`SELECT … FROM profiles WHERE workspace_id = ${wsId()} AND id = ${id}`
 * Bound by requireAuth / device auth (tenantRoute) or runWithWorkspace (jobs).
 * tests/tenant-sql.test.js fails on tenant SQL that doesn't mention workspace_id.
 */
export const wsId = (): string => currentWorkspaceId();

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  return trimmed.startsWith('"') && trimmed.endsWith('"')
    ? trimmed.slice(1, -1)
    : trimmed;
}

const rawDatabaseUrl = process.env.DATABASE_URL ?? '';
const connectionString = rawDatabaseUrl ? stripQuotes(rawDatabaseUrl) : '';

let pool: Pool | null = null;
const tableColumnCache = new Map<string, Promise<Set<string>>>();
export function invalidateColumnCache(tableName: string) {
  for(const key of tableColumnCache.keys())if(key.startsWith(`public.${tableName}:`))tableColumnCache.delete(key);
}

if (connectionString) {
  try {
    pool = new Pool({ connectionString });
    // An idle client closed by the server/PgBouncer emits 'error' on the pool;
    // without a listener node-pg rethrows it and kills the process. The pool
    // discards that client by itself, so logging is enough.
    pool.on('error', (error) => console.error('Idle database client error:', error.message));
  } catch (error) {
    console.error('Failed to parse DATABASE_URL:', error);
    throw error;
  }
}

// ── Row-level security (Phase 7.2, migrations/20261224_row_level_security.sql) ──
//
// With HOURKEEPR_RLS=on, every query made for a request or job that is bound to a
// workspace runs in a transaction that starts with
//   SET LOCAL ROLE hourkeepr_app; SELECT set_config('app.workspace_id', <ws>, true)
// so Postgres itself only returns and accepts that workspace's rows. Both
// settings end at COMMIT/ROLLBACK, so nothing leaks to the next PgBouncer client
// (never use a session-level SET through :6432). Unbound work (sign-in lookups,
// the platform console, cross-workspace job loops) runs as the login role, as
// before. HOURKEEPR_RLS unset/off is the instant rollback.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const RLS_ROLE = 'hourkeepr_app';

export function rlsEnabled(): boolean {
  return /^(1|on|true|yes)$/i.test(String(process.env.HOURKEEPR_RLS || process.env.SHIFTORA_RLS || '').trim());
}

/** The workspace RLS should enforce for the running code, or null to run as the login role. */
function rlsWorkspace(): string | null {
  if (!rlsEnabled()) return null;
  const ws = boundWorkspaceId();
  if (!ws) return null;
  if (!UUID_RE.test(ws)) throw new Error('Refusing to run a query for an invalid workspace id');
  return ws;
}

/** One round trip: start the transaction and scope it (ws is a validated uuid, so inlining is safe). */
function scopeStatement(ws: string, readWrite = true) {
  return `BEGIN${readWrite ? ' READ WRITE' : ''}; SET LOCAL ROLE ${RLS_ROLE}; SELECT set_config('app.workspace_id', '${ws}', true)`;
}

async function scopedQuery(ws: string, text: string, values: any[]) {
  const client = await pool!.connect();
  try {
    await client.query(scopeStatement(ws));
    const res = await client.query(text, values);
    await client.query('COMMIT');
    return res;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** pool.query, scoped to the bound workspace when RLS is on. */
async function runQuery(text: string, values: any[]) {
  const ws = rlsWorkspace();
  return ws ? scopedQuery(ws, text, values) : pool!.query(text, values);
}

export function getPoolStats() {
  return pool
    ? { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount }
    : null;
}

export async function withTransaction<T>(callback: (client: PoolClient) => Promise<T>) {
  if (!pool) throw new Error('DATABASE_URL environment variable is not set');
  const client = await pool.connect();
  try {
    // READ WRITE explicitly: through PgBouncer (transaction pooling) a server
    // connection can carry a session-level `SET default_transaction_read_only`
    // left by another client, which made a plain BEGIN fail with "cannot execute
    // UPDATE in a read-only transaction" (2026-12-02 screenshot clean-up).
    // Session SETs must never be sent through :6432; use SET LOCAL / BEGIN READ ONLY.
    const ws = rlsWorkspace();
    await client.query(ws ? scopeStatement(ws) : 'BEGIN READ WRITE');
    const result = await callback(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      console.error('Transaction rollback failed:', rollbackError);
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function withClient<T>(callback: (client: PoolClient) => Promise<T>) {
  if (!pool) throw new Error('DATABASE_URL environment variable is not set');
  // Under RLS a bare client would run as the login role: use a scoped transaction instead.
  if (rlsWorkspace()) return withTransaction(callback);
  const client = await pool.connect();
  try {
    return await callback(client);
  } finally {
    client.release();
  }
}

export async function queryRows(text: string, values: any[] = []) {
  if (!pool) throw new Error('DATABASE_URL environment variable is not set');
  const res = await runQuery(text, values);
  return res.rows;
}

export async function getExistingColumns(tableName: string, columnNames: string[], schemaName = 'public') {
  const cacheKey = `${schemaName}.${tableName}:${columnNames.slice().sort().join(',')}`;
  if (!tableColumnCache.has(cacheKey)) {
    tableColumnCache.set(cacheKey, (async () => {
      const rows = await queryRows(
        `SELECT column_name
         FROM information_schema.columns
         WHERE table_schema = $1
           AND table_name = $2
           AND column_name = ANY($3::text[])`,
        [schemaName, tableName, columnNames],
      );
      return new Set(rows.map((row: any) => row.column_name));
    })().catch((error) => {
      tableColumnCache.delete(cacheKey);
      throw error;
    }));
  }
  return tableColumnCache.get(cacheKey)!;
}

export const sql: any = async (strings: TemplateStringsArray, ...values: any[]) => {
  if (!pool) throw new Error('DATABASE_URL environment variable is not set');
  const text = strings.reduce(
    (acc, s, i) => acc + s + (i < values.length ? `$${i + 1}` : ''),
    ''
  );
  const res = await runQuery(text, values);
  return res.rows;
};

// ── Type helpers ──────────────────────────────────────────────────────────
// Matches public.profiles exactly
export interface User {
  id:            string;
  email:         string;
  full_name:     string;        // was: name
  role:          Role;
  department_id: string | null; // was: team_id
  employee_code: string | null;
  shift_type?:   ShiftType | null;
  created_at:    string;
  updated_at:    string;
}

export interface Screenshot {
  id:           string;
  user_id:      string;
  session_id:   string | null;
  file_url:     string;
  active_app:   string | null;
  activity_pct: number;
  captured_at:  string;
  user_name?:   string;
}

export interface Session {
  id:         string;
  user_id:    string;
  started_at: string;
  ended_at:   string | null;
  duration_s: number | null;
  notes:      string | null;
  user_name?: string;
}

