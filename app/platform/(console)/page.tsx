import { redirect } from 'next/navigation';

// Mission control arrives after the tenant and billing pages (PHASE7_PLAN.md).
// Every staff role can read the audit, so it is the landing page for now.
export default function PlatformHome() {
  redirect('/platform/audit');
}
