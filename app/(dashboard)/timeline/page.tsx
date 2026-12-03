import { Suspense } from 'react';
import TimelinePage from './timeline-page';

export default function Page() {
  return (
    <Suspense fallback={<div className="empty">Loading…</div>}>
      <TimelinePage />
    </Suspense>
  );
}
