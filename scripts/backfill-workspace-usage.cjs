#!/usr/bin/env node
// Rebuild workspace_usage_daily screenshot counts from the screenshots table
// (migrations/20261229_workspace_usage_daily.sql must be applied first).
//
//   node scripts/backfill-workspace-usage.cjs [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--url-env NAME]
//
// Defaults: from the oldest screenshot to today (UTC). One day per transaction,
// so each step is a short index range scan, not a scan of the whole 11 GB table.
// Idempotent: each day's screenshot/thumbnail/expired counts are recounted and
// overwritten. API counters and agent-reported bytes are kept as they are
// (they can only be measured live). Run it once after deploying the metering
// code; running it again later just recounts.
//
// PgBouncer rule: no session-level SET; everything is inside the transaction.
const path = require('node:path');
const fs = require('node:fs');

const root = path.join(__dirname, '..');
const args = process.argv.slice(2);
const arg = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const urlEnv = arg('--url-env') || 'DATABASE_URL';
if (urlEnv === 'DATABASE_URL' && fs.existsSync(path.join(root, '.env.local'))) process.loadEnvFile(path.join(root, '.env.local'));
const raw = process.env[urlEnv];
if (!raw) { console.error(`${urlEnv} is not set`); process.exit(2); }
const { Client } = require(path.join(root, 'node_modules', 'pg'));

const DAY_SQL = `
  INSERT INTO workspace_usage_daily (workspace_id, day, screenshots, thumbnails, expired_screenshots, expired_thumbnails, updated_at)
  SELECT s.workspace_id, $1::date,
         count(*)::int,
         -- Retention clears thumbnail_url, so this counts the thumbnails still
         -- stored. With expired_thumbnails = 0, "stored" stays exact; only the
         -- uploaded-thumbnail total of already-expired days is understated.
         count(s.thumbnail_url)::int,
         count(*) FILTER (WHERE s.storage_expired_at IS NOT NULL)::int,
         0,
         now()
    FROM screenshots s
   WHERE s.workspace_id IS NOT NULL
     AND s.captured_at >= $1::date AND s.captured_at < $1::date + 1
   GROUP BY s.workspace_id
  ON CONFLICT (workspace_id, day) DO UPDATE SET
    screenshots = EXCLUDED.screenshots,
    thumbnails = EXCLUDED.thumbnails,
    expired_screenshots = EXCLUDED.expired_screenshots,
    expired_thumbnails = EXCLUDED.expired_thumbnails,
    updated_at = now()`;

(async () => {
  const client = new Client({ connectionString: raw.trim().replace(/^"|"$/g, '') });
  await client.connect();
  try {
    let from = arg('--from');
    if (!from) {
      const r = await client.query('SELECT min(captured_at)::date::text AS d FROM screenshots');
      from = r.rows[0]?.d;
      if (!from) { console.log('No screenshots; nothing to backfill.'); return; }
    }
    const to = arg('--to') || new Date().toISOString().slice(0, 10);
    console.log(`Backfilling ${from} .. ${to}`);
    for (let d = new Date(`${from}T00:00:00Z`); d.toISOString().slice(0, 10) <= to; d.setUTCDate(d.getUTCDate() + 1)) {
      const day = d.toISOString().slice(0, 10);
      const t0 = Date.now();
      await client.query('BEGIN READ WRITE');
      await client.query("SET LOCAL statement_timeout = '120s'");
      const res = await client.query(DAY_SQL, [day]);
      await client.query('COMMIT');
      console.log(`${day}: ${res.rowCount} workspace row(s) in ${Date.now() - t0} ms`);
    }
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Backfill failed:', e.message);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
})();
