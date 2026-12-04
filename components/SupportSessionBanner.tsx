'use client';

// Shown on every page while HourKeepr support is inside the workspace
// (token with a `support` claim, lib/support-access). "End session" signs the
// support browser out; the access itself is ended from the console or by the
// customer in Settings → Security.

import { useMemo } from 'react';
import { useRouter } from 'next/navigation';
import { useAuthStore } from '@/store/auth';
import { Icon } from '@/components/ui';

type Claim = { support?: { staff: string; scope: 'read' | 'full' }; exp?: number };

export function readSupportClaim(token: string | null): Claim | null {
  if (!token) return null;
  try {
    const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const c = JSON.parse(atob(part + '==='.slice((part.length + 3) % 4))) as Claim;
    return c.support ? c : null;
  } catch { return null; }
}

export function SupportSessionBanner() {
  const { token, logout } = useAuthStore();
  const router = useRouter();
  const claim = useMemo(() => readSupportClaim(token), [token]);
  if (!claim?.support) return null;
  const ends = claim.exp ? new Date(claim.exp * 1000).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : null;
  return (
    <div className="preview" role="status" style={{ marginBottom: 14 }}>
      <Icon name="eye" size={16} />
      <span style={{ flex: 1 }}>
        HourKeepr support session by <b>{claim.support.staff}</b> · {claim.support.scope === 'read' ? 'read-only' : 'full access'}{ends ? ` · ends ${ends}` : ''}. Every action is written to the platform audit log and shown to the customer.
      </span>
      <button type="button" className="btn sm" onClick={() => { logout(); router.replace('/login'); }}>End session</button>
    </div>
  );
}
