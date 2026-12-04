import { NextRequest } from 'next/server';
import { err, ok, requireAuth } from '@/lib/api';
import { queryRows, wsId } from '@/lib/db';
import { emitSocketEvent } from '@/lib/socket';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// Messages addressed to the signed-in person (the alerts table), for any role:
// employees read admin messages; admins read employees' replies.
//   GET                      last 100
//   POST { replyTo, body }   reply to the sender of a message
//   PATCH { id } | { all }   mark read

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  try {
    const unreadOnly = req.nextUrl.searchParams.get('unread') === '1';
    // Replies carry the message they answer (metadata.reply_to), shown as context.
    const rows = await queryRows(
      `SELECT a.id, a.alert_type, a.title, a.description, a.metadata, COALESCE(a.is_read, false) AS is_read, a.created_at,
              o.description AS reply_to_body, o.title AS reply_to_title
       FROM alerts a
       LEFT JOIN alerts o ON o.id::text = a.metadata->>'reply_to' AND o.workspace_id = a.workspace_id
       WHERE a.employee_id = $1 AND a.workspace_id = $2 ${unreadOnly ? 'AND NOT COALESCE(a.is_read, false)' : ''} ORDER BY a.created_at DESC LIMIT 100`,
      [user.sub, wsId()],
    );
    return ok(rows.map((r: any) => ({
      id: String(r.id),
      type: r.alert_type,
      title: r.title,
      body: r.description,
      from: r.metadata?.from_name || null,
      canReply: !!r.metadata?.from_id && r.metadata.from_id !== user.sub,
      read: !!r.is_read,
      at: r.created_at,
      inReplyTo: r.reply_to_body || r.reply_to_title || null,
    })));
  } catch (e: any) {
    console.error('GET /api/me/messages error:', e?.message || e);
    return err('Couldn’t load messages', 500);
  }
});

export const POST = tenantRoute(async function POST(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  const body = await req.json().catch(() => ({}));
  const text = String(body?.body ?? '').trim().slice(0, 2000);
  if (!text) return err('Write a message first', 400);
  try {
    const [orig] = await queryRows(`SELECT id, metadata FROM alerts WHERE id::text = $1 AND employee_id = $2 AND workspace_id = $3`, [String(body?.replyTo ?? ''), user.sub, wsId()]);
    if (!orig) return err('Message not found', 404);
    const to = orig.metadata?.from_id;
    if (!to || to === user.sub) return err('This message can’t be replied to. It was sent before replies were possible.', 400);
    const [recipient] = await queryRows(`SELECT id FROM public.profiles WHERE id = $1 AND workspace_id = $2 AND COALESCE(account_status, 'active') = 'active'`, [to, wsId()]);
    if (!recipient) return err('The sender’s account is no longer active', 410);
    const metadata = { from_id: user.sub, from_name: user.name || null, reply_to: String(orig.id) };
    const title = `Reply from ${user.name || 'an employee'}`;
    const [row] = await queryRows(
      `INSERT INTO alerts (employee_id, alert_type, title, description, severity, status, metadata, workspace_id)
       VALUES ($1, 'message_reply', $2, $3, 'low', 'open', $4, $5) RETURNING id, created_at`,
      [to, title, text, metadata, wsId()],
    );
    await queryRows(`UPDATE alerts SET is_read = true WHERE id = $1 AND workspace_id = $2`, [orig.id, wsId()]).catch(() => {});
    try {
      await emitSocketEvent('new-alert', {
        id: row.id, employee_id: to, alert_type: 'message_reply', title, description: text, severity: 'low', status: 'open', metadata, is_read: false, sent_at: row.created_at, created_at: row.created_at,
      }, { toEmployeeId: to });
    } catch { /* real-time delivery is best effort */ }
    return ok({ ok: true, id: String(row.id) }, 201);
  } catch (e: any) {
    console.error('POST /api/me/messages error:', e?.message || e);
    return err('Couldn’t send the reply', 500);
  }
});

export const PATCH = tenantRoute(async function PATCH(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  const body = await req.json().catch(() => ({}));
  try {
    if (body?.all) await queryRows(`UPDATE alerts SET is_read = true WHERE employee_id = $1 AND workspace_id = $2 AND NOT COALESCE(is_read, false)`, [user.sub, wsId()]);
    else await queryRows(`UPDATE alerts SET is_read = true WHERE id::text = $1 AND employee_id = $2 AND workspace_id = $3`, [String(body?.id ?? ''), user.sub, wsId()]);
    return ok({ ok: true });
  } catch (e: any) {
    return err('Couldn’t update', 500);
  }
});
