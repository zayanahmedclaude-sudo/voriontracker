'use client';

// Console home: the Overview for staff who can see tenants, otherwise the
// platform audit (every staff role can read it).

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { pfetch, type StaffMe } from '@/lib/platform/client';

export default function PlatformHome() {
  const router = useRouter();
  useEffect(() => {
    pfetch<{ staff: StaffMe }>('/api/platform/me')
      .then((d) => router.replace(d.staff.permissions.includes('view_tenants') ? '/platform/overview' : '/platform/audit'))
      .catch(() => router.replace('/platform/audit'));
  }, [router]);
  return <span className="spin" aria-label="Loading" />;
}
