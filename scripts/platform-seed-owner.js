// Creates the first HourKeepr Platform owner and prints a one-time invite link.
//
//   node scripts/platform-seed-owner.js --email you@company.com --name "Your Name" [--url https://app.example.com]
//
// No password is typed here (so none ends up in shell history): the owner opens
// the link, chooses a password, then sets up two-step sign-in on first sign-in.
// Refuses to run when an active Platform owner already exists; invite more
// staff from the console instead. Needs migrations/20261209_platform_console.sql.

require('dotenv').config({ path: '.env.local' });
const crypto = require('crypto');
const { Pool } = require('pg');

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? String(process.argv[i + 1] || '').trim() : '';
}

async function main() {
  const email = arg('email').toLowerCase();
  const name = arg('name');
  const base = (arg('url') || process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000').replace(/\/+$/, '');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !name) {
    console.error('Usage: node scripts/platform-seed-owner.js --email you@company.com --name "Your Name" [--url https://app.example.com]');
    process.exit(2);
  }
  const url = (process.env.PLATFORM_DATABASE_URL || process.env.DATABASE_URL || '').replace(/^"|"$/g, '');
  if (!url) throw new Error('DATABASE_URL is required');
  const pool = new Pool({ connectionString: url });
  try {
    const { rows: owners } = await pool.query(`SELECT email FROM platform_staff WHERE role_key = 'owner' AND status = 'active'`);
    if (owners.length) {
      console.error(`An active Platform owner already exists (${owners.map((o) => o.email).join(', ')}). Invite staff from the console.`);
      process.exit(1);
    }
    const token = crypto.randomBytes(32).toString('base64url');
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    const { rows: [row] } = await pool.query(
      `INSERT INTO platform_staff (email, full_name, role_key, status, invite_token_hash, invite_expires_at)
       VALUES ($1, $2, 'owner', 'invited', $3, now() + interval '2 days')
       ON CONFLICT ((lower(email))) DO UPDATE
         SET full_name = EXCLUDED.full_name, role_key = 'owner', status = 'invited',
             invite_token_hash = EXCLUDED.invite_token_hash, invite_expires_at = EXCLUDED.invite_expires_at, updated_at = now()
       RETURNING id`,
      [email, name, hash],
    );
    await pool.query(
      `INSERT INTO platform_audit (actor_staff_id, actor_label, action, target_type, target_id)
       VALUES (NULL, 'Command line', $1, 'staff', $2)`,
      [`Platform owner created: ${name}`, row.id],
    );
    console.log(`\nPlatform owner ${name} <${email}> is ready.`);
    console.log('Open this link within 2 days to choose a password (it works once):\n');
    console.log(`  ${base}/platform/invite?token=${token}\n`);
  } finally {
    await pool.end();
  }
}

main().catch((e) => { console.error(e.message || e); process.exit(1); });
