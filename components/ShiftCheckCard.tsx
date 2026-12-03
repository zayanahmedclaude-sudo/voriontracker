'use client';

// Shift check (Schedule → Today): people whose usual start, over the last
// three weeks, is 30+ minutes away from their scheduled shift. Only shown
// once someone has 14+ tracked days. It suggests a review; it never changes
// a schedule.

import { useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore } from '@/store/auth';
import { useTimeDisplay } from '@/lib/useTimeDisplay';
import { Icon, Who } from '@/components/ui';
import { cityOf, clockText } from '@/lib/working-hours';

type CheckPerson = { id: string; name: string; department: string | null; days: number; medianDiffMin: number; usualStartMin: number; shiftZone?: string; scheduledStart: string | null };
type Check = { from: string; to: string; people: CheckPerson[] };

// The check reads 21 days of activity, so keep one result per page load for a while.
let cache: { at: number; data: Check | null } | null = null;
const TTL = 10 * 60_000;

const gap = (min: number) => {
  const a = Math.abs(min);
  const t = a >= 60 ? `${Math.floor(a / 60)} h${a % 60 ? ` ${a % 60} min` : ''}` : `${a} min`;
  return `${t} ${min > 0 ? 'after' : 'before'}`;
};

export default function ShiftCheckCard({ onReview }: { onReview: () => void }) {
  const { token } = useAuthStore();
  const td = useTimeDisplay();
  const [data, setData] = useState<Check | null>(cache && Date.now() - cache.at < TTL ? cache.data : null);
  const [loading, setLoading] = useState(!(cache && Date.now() - cache.at < TTL));

  useEffect(() => {
    if (!token || (cache && Date.now() - cache.at < TTL)) return;
    let live = true;
    apiFetch<Check>('/api/working-hours?view=check', { token, expect: 'json' })
      .then((d) => { cache = { at: Date.now(), data: d }; if (live) setData(d); })
      .catch(() => { cache = { at: Date.now(), data: null }; })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [token]);

  if (loading) {
    return (
      <section className="card pad row" aria-live="polite" style={{ gap: 10 }}>
        <Icon name="refresh" size={15} />
        <span className="sub">Checking the last 3 weeks of start times…</span>
      </section>
    );
  }
  if (!data?.people.length) return null;

  const clock24 = !!td.prefs.clock24h;
  return (
    <section className="card" aria-label="Shift check">
      <div className="hd">
        <h2>Shift check</h2>
        <span className="note">Usual start times from {td.day(data.from, { short: true })} to {td.day(data.to, { short: true })}. Nothing changes unless you edit the schedule.</span>
      </div>
      <div className="list">
        {data.people.map((p) => {
          const zone = p.shiftZone || td.workspaceZone;
          const usual = clockText(p.usualStartMin, clock24);
          return (
            <div key={p.id} className="li">
              <Who name={p.name} detail={p.department || undefined} />
              <span className="sub" style={{ flex: '1 1 260px' }}>
                {p.name.split(' ')[0]} usually starts {usual}, {gap(p.medianDiffMin)} their {p.scheduledStart ? td.clock(p.scheduledStart) : ''} shift ({cityOf(zone)} time, {p.days} days).
              </span>
              <button type="button" className="btn sm" aria-label={`Review ${p.name} in the week view`} onClick={onReview}>Review</button>
            </div>
          );
        })}
      </div>
    </section>
  );
}
