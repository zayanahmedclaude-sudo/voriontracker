// Staff invites (Phase 7, P2). The invite link is returned to the inviter and,
// when SMTP is configured, also emailed. Only a hash of the token is stored.

import type { NextRequest } from 'next/server';
import { hasSmtpConfig, sendInviteEmail } from '@/lib/mailer';
import { pq } from './db';
import { hashToken, newInviteToken } from './auth';

export const INVITE_DAYS = 7;

export function appOrigin(req: NextRequest) {
  return (process.env.NEXT_PUBLIC_APP_URL || req.nextUrl.origin).replace(/\/+$/, '');
}

/** Gives the staff member a fresh invite link (the old one stops working). */
export async function issueInvite(req: NextRequest, staffId: string) {
  const token = newInviteToken();
  const [s] = await pq<{ email: string; full_name: string; role_name: string }>(
    `UPDATE platform_staff s SET invite_token_hash = $2, invite_expires_at = now() + make_interval(days => $3), updated_at = now()
       FROM platform_staff_roles r WHERE s.id = $1 AND r.key = s.role_key
     RETURNING s.email, s.full_name, r.name AS role_name`,
    [staffId, hashToken(token), INVITE_DAYS],
  );
  const inviteUrl = `${appOrigin(req)}/platform/invite?token=${encodeURIComponent(token)}`;
  let emailed = false;
  if (hasSmtpConfig()) {
    try {
      await sendInviteEmail({ to: s.email, name: s.full_name, role: `HourKeepr platform ${s.role_name}`, actionUrl: inviteUrl });
      emailed = true;
    } catch (e) {
      console.error('[platform] invite email failed:', (e as Error)?.message || e);
    }
  }
  return { inviteUrl, emailed };
}

export async function activeOwnerCount() {
  const [r] = await pq<{ n: number }>(`SELECT count(*)::int AS n FROM platform_staff WHERE role_key = 'owner' AND status = 'active'`);
  return r?.n || 0;
}
