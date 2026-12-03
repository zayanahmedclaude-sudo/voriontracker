'use client';

// Employee requests moved to Workforce → Timesheets. Old links land there.

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';

export default function RequestsRedirect() {
  const router = useRouter();
  useEffect(() => { router.replace('/timesheets'); }, [router]);
  return <div className="empty">Taking you to Timesheets…</div>;
}
