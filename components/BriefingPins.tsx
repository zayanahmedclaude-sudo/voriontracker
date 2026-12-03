'use client';

// Briefing → "Pinned by you" (prototype pHome pins). Charts the signed-in
// person pinned from Reports, drawn from the snapshot saved when pinned.
// Hidden when there are none (or before the Phase 6 database update).

import { useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore } from '@/store/auth';
import { useUI } from '@/components/ui';
import { useTimeDisplay } from '@/lib/useTimeDisplay';

type Pin = { id: string; title: string; createdAt: string; chart: { report?: string; unit?: string; rows?: Array<[string, number]>; range?: string } };

const COLORS: Record<string, string> = { top_apps: 'var(--blue)', most_hours: 'var(--amber)' };

function PinChart({ pin }: { pin: Pin }) {
  const rows = Array.isArray(pin.chart?.rows) ? pin.chart.rows : [];
  const unit = pin.chart?.unit || '';
  const color = COLORS[pin.chart?.report || ''] || 'var(--lime)';
  const max = Math.max(1, ...rows.map((r) => Number(r[1]) || 0));
  if (!rows.length) return null;
  return (
    <div style={{ marginTop: 10 }}>
      <div style={{ display: 'flex', alignItems: 'flex-end', gap: 8, height: 96, borderBottom: '1px solid var(--line)' }}>
        {rows.map(([l, v], k) => (
          <div key={`${l}-${k}`} title={`${l}: ${v}${unit}`} style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'flex-end', height: '100%', gap: 4 }}>
            <span className="mono" style={{ fontSize: 10.5, color: 'var(--ink2)' }}>{v}{unit}</span>
            <div style={{ width: '100%', maxWidth: 36, height: Math.max(3, Math.round(((Number(v) || 0) / max) * 64)), background: color, borderRadius: '6px 6px 2px 2px' }} />
          </div>
        ))}
      </div>
      <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
        {rows.map(([l], k) => <div key={`${l}-${k}`} style={{ flex: 1, textAlign: 'center', fontSize: 11, color: 'var(--ink2)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{l}</div>)}
      </div>
    </div>
  );
}

export default function BriefingPins() {
  const { token } = useAuthStore();
  const { toast } = useUI();
  const td = useTimeDisplay();
  const [pins, setPins] = useState<Pin[]>([]);

  useEffect(() => {
    if (!token) return;
    let live = true;
    apiFetch<{ migrated: boolean; pins: Pin[] }>('/api/briefing-pins', { token, expect: 'json' })
      .then((d) => { if (live) setPins(Array.isArray(d?.pins) ? d.pins : []); })
      .catch(() => { /* no pins shown */ });
    return () => { live = false; };
  }, [token]);

  const unpin = async (p: Pin) => {
    if (!token) return;
    try {
      await apiFetch(`/api/briefing-pins?id=${encodeURIComponent(p.id)}`, { token, method: 'DELETE', expect: 'json' });
      setPins((list) => list.filter((x) => x.id !== p.id));
      toast('Unpinned');
    } catch (e: any) { toast(e?.message || 'Couldn’t unpin it', 'warn'); }
  };

  if (!pins.length) return null;
  return (
    <section className="card">
      <div className="hd"><h2>Pinned by you</h2><span className="note">{pins.length} pinned</span></div>
      <div className="list">
        {pins.map((p) => (
          <div key={p.id} className="li" style={{ alignItems: 'flex-start' }}>
            <div style={{ flex: '1 1 260px', minWidth: 0 }}>
              <div style={{ fontSize: 13.5, fontWeight: 500 }}>{p.title}</div>
              <div className="note">pinned {td.date(p.createdAt, undefined, { short: true })}</div>
              <PinChart pin={p} />
            </div>
            <button type="button" className="btn sm gh" onClick={() => void unpin(p)}>Unpin</button>
          </div>
        ))}
      </div>
    </section>
  );
}
