import { NextRequest } from 'next/server';
import { pq } from '@/lib/platform/db';
import { pErr, pOk, platformAudit, requireStaff } from '@/lib/platform/auth';
import { PLANS } from '@/lib/platform/tenants';

export const dynamic = 'force-dynamic';

// Announcements (prototype pAnnounce). Everyone with View tenants can read;
// publishing and retracting need Support sessions (customer-facing contact).
// POST { title, body, audience: 'all' | 'plan:<Plan>' | 'tenant:<id>', tone?, endsAt? }
// Delivery is the in-app banner; email arrives later.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(req: NextRequest) {
  const staff = await requireStaff(req, 'view_tenants');
  if (!('id' in staff)) return staff;
  const [items, tenants] = await Promise.all([
    pq(`SELECT a.id, a.title, a.body, a.audience_type, a.audience_value, a.channel, a.tone, a.starts_at, a.ends_at, a.retracted_at, a.created_at,
               s.full_name AS created_by_name, w.name AS tenant_name,
               (a.retracted_at IS NULL AND (a.ends_at IS NULL OR a.ends_at > now())) AS live
          FROM announcements a
          LEFT JOIN platform_staff s ON s.id = a.created_by
          LEFT JOIN workspaces w ON a.audience_type = 'tenant' AND w.id::text = a.audience_value
         ORDER BY a.created_at DESC LIMIT 100`),
    pq(`SELECT id, name FROM workspaces WHERE deleted_at IS NULL ORDER BY is_platform_home DESC, name`),
  ]);
  return pOk({ items, tenants, plans: PLANS, canPublish: staff.permissions.includes('support_sessions') });
}

export async function POST(req: NextRequest) {
  const staff = await requireStaff(req, 'support_sessions');
  if (!('id' in staff)) return staff;
  let body: any;
  try { body = await req.json(); } catch { return pErr('Invalid request'); }
  const title = String(body?.title || '').trim();
  const text = String(body?.body || '').trim();
  if (!title || title.length > 120) return pErr('Add a title (up to 120 characters)');
  if (!text || text.length > 1000) return pErr('Add a message (up to 1000 characters)');
  const tone = body?.tone === 'warning' ? 'warning' : 'info';
  const audience = String(body?.audience || 'all');
  let type = 'all';
  let value: string | null = null;
  let label = 'All tenants';
  if (audience.startsWith('plan:')) {
    value = audience.slice(5);
    if (!(PLANS as readonly string[]).includes(value)) return pErr('Pick a plan');
    type = 'plan'; label = `${value} plan`;
  } else if (audience.startsWith('tenant:')) {
    value = audience.slice(7);
    if (!UUID.test(value)) return pErr('Pick a tenant');
    const [t] = await pq<{ name: string }>(`SELECT name FROM workspaces WHERE id = $1 AND deleted_at IS NULL`, [value]);
    if (!t) return pErr('Pick a tenant');
    type = 'tenant'; label = t.name;
  } else if (audience !== 'all') return pErr('Pick who sees it');
  let endsAt: string | null = null;
  if (body?.endsAt) {
    const d = new Date(String(body.endsAt));
    if (Number.isNaN(d.getTime()) || d.getTime() <= Date.now()) return pErr('The end date must be in the future');
    endsAt = d.toISOString();
  }
  const [row] = await pq<{ id: string }>(
    `INSERT INTO announcements (title, body, audience_type, audience_value, channel, tone, ends_at, created_by)
     VALUES ($1, $2, $3, $4, 'banner', $5, $6, $7) RETURNING id`,
    [title, text, type, value, tone, endsAt, staff.id]);
  await platformAudit(req, { actor: staff, action: `Announcement published: ${title} to ${label}`, workspaceId: type === 'tenant' ? value : null, targetType: 'announcement', targetId: row.id });
  return pOk({ id: row.id }, 201);
}
