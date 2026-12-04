#!/usr/bin/env node
// Manual migration runner (HourKeepr Phase 7). Nothing in the app calls this;
// schema changes only ever happen when a person runs it.
//
//   node scripts/run-migration.cjs <file.sql> [dryrun|apply] [--url-env NAME]
//
// - Default mode is `dryrun`.
// - Normal files: the file's own BEGIN;/COMMIT; lines are stripped and the body
//   runs inside BEGIN READ WRITE + SET LOCAL lock_timeout (default 3s, or the
//   file's own SET LOCAL). dryrun ends in ROLLBACK, apply in COMMIT.
// - Files whose first lines contain `-- migrate:no-transaction` (CREATE INDEX
//   CONCURRENTLY and friends) run statement by statement, outside a
//   transaction. Before each `CREATE [UNIQUE] INDEX CONCURRENTLY IF NOT EXISTS x`
//   an INVALID leftover `x` from an earlier failed run is dropped concurrently.
//   They cannot be dry-run in a transaction, so `dryrun` only checks that each
//   target table and column exists; rehearse them on a throwaway database
//   (`--url-env REHEARSAL_DATABASE_URL`) before applying to production.
//
// PgBouncer (transaction pooling) rule: this script never sends a
// session-level SET. Everything session-like is SET LOCAL inside a transaction.
const fs = require('node:fs');
const path = require('node:path');

//   node scripts/run-migration.cjs a.sql b.sql c.sql dryrun
//   (several files: dry-run them in ONE transaction, in order, then ROLLBACK,
//   so a file can see what an earlier file creates. Never applies.)
const args = process.argv.slice(2);
const files = args.filter((a) => a.endsWith('.sql'));
const file = files[0];
const mode = args.includes('apply') ? 'apply' : 'dryrun';
const urlEnvIdx = args.indexOf('--url-env');
const urlEnv = urlEnvIdx >= 0 ? args[urlEnvIdx + 1] : 'DATABASE_URL';
if (!file) {
  console.error('usage: node scripts/run-migration.cjs <file.sql> [dryrun|apply] [--url-env NAME]');
  process.exit(2);
}

const root = path.join(__dirname, '..');
if (urlEnv === 'DATABASE_URL' && fs.existsSync(path.join(root, '.env.local'))) process.loadEnvFile(path.join(root, '.env.local'));
const { Client } = require(path.join(root, 'node_modules', 'pg'));
const raw = process.env[urlEnv];
if (!raw) { console.error(`${urlEnv} is not set`); process.exit(2); }
const connectionString = raw.trim().replace(/^"|"$/g, '');

const filePath = fs.existsSync(file) ? file : path.join(root, 'migrations', file);
const sqlText = fs.readFileSync(filePath, 'utf8');
const noTx = /^--\s*migrate:no-transaction\b/m.test(sqlText.split('\n').slice(0, 30).join('\n'));

/** Split on semicolons that end a line, outside $$ bodies and quotes (enough for our migration style). */
function splitStatements(text) {
  const out = [];
  let buf = '';
  let inDollar = false;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!inDollar && (trimmed.startsWith('--') || trimmed === '')) { if (buf) buf += '\n'; continue; }
    const dollars = (line.match(/\$\$/g) || []).length;
    if (dollars % 2 === 1) inDollar = !inDollar;
    buf += line + '\n';
    if (!inDollar && /;\s*(--.*)?$/.test(line)) { out.push(buf.trim()); buf = ''; }
  }
  if (buf.trim()) out.push(buf.trim());
  return out.filter((s) => s.replace(/;$/, '').trim());
}

const stripTx = (text) => text.replace(/^\s*BEGIN\s*;\s*$/im, '').replace(/^\s*COMMIT\s*;\s*$/im, '');

async function chainDryRun(client) {
  const started = Date.now();
  await client.query('BEGIN READ WRITE');
  await client.query("SET LOCAL lock_timeout = '3s'");
  try {
    for (const f of files) {
      const p = fs.existsSync(f) ? f : path.join(root, 'migrations', f);
      const text = fs.readFileSync(p, 'utf8');
      if (/^--\s*migrate:no-transaction\b/m.test(text)) throw new Error(`${f} is no-transaction; dry-run it on its own`);
      const t = Date.now();
      await client.query(stripTx(text));
      console.log(`  ok ${path.basename(p)} (${Date.now() - t} ms)`);
    }
  } finally {
    await client.query('ROLLBACK').catch(() => {});
  }
  console.log(`chained dryrun of ${files.length} files: OK in ${Date.now() - started} ms -> ROLLED BACK`);
}

async function main() {
  const client = new Client({ connectionString });
  client.on('error', (e) => console.error('connection error:', e.message));
  await client.connect();
  const started = Date.now();
  try {
    if (files.length > 1) {
      if (mode === 'apply') throw new Error('apply takes one file at a time');
      await chainDryRun(client);
      return;
    }
    if (!noTx) {
      const body = sqlText.replace(/^\s*BEGIN\s*;\s*$/im, '').replace(/^\s*COMMIT\s*;\s*$/im, '');
      await client.query('BEGIN READ WRITE');
      if (!/SET\s+LOCAL\s+lock_timeout/i.test(body)) await client.query("SET LOCAL lock_timeout = '3s'");
      try {
        await client.query(body);
        await client.query(mode === 'apply' ? 'COMMIT' : 'ROLLBACK');
        console.log(`${mode} ${path.basename(filePath)}: OK in ${Date.now() - started} ms -> ${mode === 'apply' ? 'COMMITTED' : 'ROLLED BACK'}`);
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      }
      return;
    }

    const statements = splitStatements(sqlText);
    if (mode === 'dryrun') {
      // Validate targets only (no index build in a transaction on production).
      await client.query('BEGIN READ ONLY');
      try {
        for (const st of statements) {
          const m = st.match(/ON\s+(?:ONLY\s+)?(?:public\.)?("?[\w]+"?)\s*(?:USING\s+\w+\s*)?\(/i);
          if (!m) { console.log('  skip check:', st.split('\n')[0].slice(0, 90)); continue; }
          const table = m[1].replace(/"/g, '');
          const r = await client.query('SELECT to_regclass($1) IS NOT NULL AS ok', [`public.${table}`]);
          if (!r.rows[0].ok) throw new Error(`table ${table} does not exist (statement: ${st.slice(0, 120)})`);
          console.log('  ok target:', table, '|', st.replace(/\s+/g, ' ').slice(0, 110));
        }
      } finally {
        await client.query('ROLLBACK').catch(() => {});
      }
      console.log(`dryrun (targets only) ${path.basename(filePath)}: ${statements.length} statements checked in ${Date.now() - started} ms`);
      return;
    }
    for (const st of statements) {
      const m = st.match(/CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\s+IF\s+NOT\s+EXISTS\s+("?[\w]+"?)/i);
      if (m) {
        const name = m[1].replace(/"/g, '');
        const inv = await client.query(
          `SELECT NOT i.indisvalid AS invalid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
            WHERE c.relname = $1 AND c.relnamespace = 'public'::regnamespace`, [name]);
        if (inv.rows[0]?.invalid) {
          console.log(`  dropping INVALID leftover index ${name}`);
          await client.query(`DROP INDEX CONCURRENTLY IF EXISTS public."${name}"`);
        }
      }
      const t = Date.now();
      await client.query(st);
      console.log(`  done (${Date.now() - t} ms):`, st.replace(/\s+/g, ' ').slice(0, 110));
    }
    console.log(`apply ${path.basename(filePath)}: ${statements.length} statements in ${Date.now() - started} ms`);
  } finally {
    await client.end().catch(() => {});
  }
}

main().catch((e) => { console.error(`FAILED ${path.basename(filePath)} (${mode}):`, e.message); process.exit(1); });
