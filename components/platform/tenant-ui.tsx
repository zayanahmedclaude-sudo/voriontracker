'use client';

import { Pill } from '@/components/ui';

export type Usage = { seatsUsed: number | null; devices: number | null; agentsOnline: number | null; screenshotsThisMonth: number | null; lastActivity: string | null } | null;
export type Tenant = {
  id: string; name: string; slug: string | null; status: 'trial' | 'active' | 'suspended' | 'closed'; plan: string | null;
  seat_limit: number | null; region: string; trial_ends_at: string | null; created_at: string; is_platform_home: boolean;
  suspended_at: string | null; suspended_reason: string | null; owner_name: string | null; owner_email: string | null;
  ai_enabled: boolean | null; live_view_enabled: boolean | null; screenshots_enabled: boolean | null; usb_monitoring_enabled: boolean | null;
  screenshot_retention_days: number | null; update_ring?: 'early' | 'stable' | 'paused'; usage: Usage;
};

export const daysLeft = (iso: string | null) => (iso ? Math.max(0, Math.ceil((new Date(iso).getTime() - Date.now()) / 86_400_000)) : 0);
export const regionLabel = (r: string) => (r === 'default' ? 'Default region' : r);
export const overSeats = (t: Tenant) => t.seat_limit != null && t.usage?.seatsUsed != null && t.usage.seatsUsed > t.seat_limit;

export function TenantStatus({ t }: { t: Tenant }) {
  if (t.status === 'suspended') return <Pill tone="r">Suspended</Pill>;
  if (t.status === 'trial') return <Pill tone="a">Trial · {daysLeft(t.trial_ends_at)} days left</Pill>;
  if (t.status === 'closed') return <Pill tone="n">Closed</Pill>;
  return <Pill tone="g">Active</Pill>;
}
