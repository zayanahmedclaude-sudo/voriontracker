import { Suspense } from 'react';
import ScreenshotsPage from './screenshots-page';

export default function Page() {
  return (
    <Suspense fallback={<div className="empty">Loading…</div>}>
      <ScreenshotsPage />
    </Suspense>
  );
}
