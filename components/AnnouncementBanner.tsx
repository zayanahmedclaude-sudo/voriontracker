'use client';

// Banner for announcements from HourKeepr (platform console → Announcements).
// Drop <AnnouncementBanner /> at the top of the dashboard layout's main area.
// Each person can dismiss an announcement; that's remembered in this browser.

import { useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore } from '@/store/auth';
import { Icon } from '@/components/ui';

type A = { id: string; title: string; body: string; tone: 'info' | 'warning' };
const KEY = 'hourkeepr-dismissed-announcements';

function dismissed(): string[] {
  try { return JSON.parse(localStorage.getItem(KEY) || '[]'); } catch { return []; }
}

export function AnnouncementBanner() {
  const { token } = useAuthStore();
  const [items, setItems] = useState<A[]>([]);
  const [maintenance, setMaintenance] = useState<{ on: boolean; message: string } | null>(null);

  useEffect(() => {
    if (!token) return;
    const load = () => apiFetch<{ announcements: A[]; maintenance?: { on: boolean; message: string } | null }>('/api/announcements', { token, expect: 'json' })
      .then((d) => { const gone = dismissed(); setItems(d.announcements.filter((a) => !gone.includes(a.id))); setMaintenance(d.maintenance || null); })
      .catch(() => setItems([]));
    void load();
    const t = window.setInterval(load, 120_000); // maintenance can start or end while the page is open
    return () => window.clearInterval(t);
  }, [token]);

  if (!items.length && !maintenance) return null;
  const close = (id: string) => {
    try { localStorage.setItem(KEY, JSON.stringify([...dismissed(), id].slice(-50))); } catch { /* private mode */ }
    setItems((x) => x.filter((a) => a.id !== id));
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 14 }}>
      {maintenance && (
        <div className="card row" role="alert" style={{ padding: '10px 14px', flexWrap: 'nowrap', gap: 10, borderColor: 'color-mix(in srgb, var(--warning) 35%, transparent)' }}>
          <Icon name="alert" size={16} color="var(--amber)" />
          <span style={{ flex: 1, fontSize: 13.5 }}><b style={{ fontWeight: 600 }}>Maintenance</b> <span className="sub">{maintenance.message || 'HourKeepr is being updated. You can look around, but changes can’t be saved right now.'}</span></span>
        </div>
      )}
      {items.map((a) => (
        <div key={a.id} className="card row" role="status"
          style={{ padding: '10px 14px', flexWrap: 'nowrap', gap: 10, borderColor: a.tone === 'warning' ? 'color-mix(in srgb, var(--warning) 35%, transparent)' : undefined }}>
          <Icon name="mega" size={16} color={a.tone === 'warning' ? 'var(--amber)' : 'var(--lime)'} />
          <span style={{ flex: 1, fontSize: 13.5 }}><b style={{ fontWeight: 600 }}>{a.title}</b> <span className="sub">{a.body}</span></span>
          <button type="button" className="btn gh sm" aria-label="Dismiss announcement" onClick={() => close(a.id)}><Icon name="x" size={14} /></button>
        </div>
      ))}
    </div>
  );
}
