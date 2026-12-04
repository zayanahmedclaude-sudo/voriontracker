// Database access for the platform console (Phase 7).
//
// The console works across every workspace, so it gets its own pool. Today it
// falls back to DATABASE_URL; once row-level security is on (step 7.2) set
// PLATFORM_DATABASE_URL to the BYPASSRLS `hourkeepr_platform` role and keep the
// tenant app on the restricted role. Never import this from tenant code.

import { Pool, type PoolClient } from 'pg';

let pool: Pool | null = null;

function getPool() {
  if (pool) return pool;
  const raw = (process.env.PLATFORM_DATABASE_URL || process.env.DATABASE_URL || '').trim().replace(/^"|"$/g, '');
  if (!raw) throw new Error('DATABASE_URL environment variable is not set');
  pool = new Pool({ connectionString: raw, max: 5 });
  return pool;
}

export async function pq<T = any>(text: string, values: unknown[] = []): Promise<T[]> {
  const res = await getPool().query(text, values);
  return res.rows as T[];
}

export async function ptx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** 42P01 undefined_table / 42703 undefined_column: migration not applied yet. */
export const isMissingPlatformSchema = (e: unknown) => ['42P01', '42703'].includes(String((e as { code?: string })?.code));
export const PLATFORM_MIGRATION_NEEDED = 'Run migrations/20261209_platform_console.sql on the database first.';
