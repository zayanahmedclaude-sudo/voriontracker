'use client';

// Banner for announcements from Shiftora (platform console → Announcements).
// Drop <AnnouncementBanner /> at the top of the dashboard layout's main area.
// Each person can dismiss an announcement; that's remembered in this browser.

import { useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore } from '@/store/auth';
import { Icon } from '@/components/ui';

type A = { id: string; title: string; body: string; tone: 'info' | 'warning' };
const KEY = 'shiftora-dismissed-announcements';

function dismissed(): string[] {
  try { return JSON.parse(localStorage.getItem(KEY) || '[]'); } catch { return []; }
}

export function AnnouncementBanner() {
  const { token } = useAuthStore();
  const [items, setItems] = useState<A[]>([]);

  useEffect(() => {
    if (!token) return;
    apiFetch<{ announcements: A[] }>('/api/announcements', { token, expect: 'json' })
      .then((d) => { const gone = dismissed(); setItems(d.announcements.filter((a) => !gone.includes(a.id))); })
      .catch(() => setItems([]));
  }, [token]);

  if (!items.length) return null;
  const close = (id: string) => {
    try { localStorage.setItem(KEY, JSON.stringify([...dismissed(), id].slice(-50))); } catch { /* private mode */ }
    setItems((x) => x.filter((a) => a.id !== id));
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 14 }}>
      {items.map((a) => (
        <div key={a.id} className="card row" role="status"
          style={{ padding: '10px 14px', flexWrap: 'nowrap', gap: 10, borderColor: a.tone === 'warning' ? '#4A3A1A' : undefined }}>
          <Icon name="mega" size={16} color={a.tone === 'warning' ? 'var(--amber)' : 'var(--lime)'} />
          <span style={{ flex: 1, fontSize: 13.5 }}><b style={{ fontWeight: 600 }}>{a.title}</b> <span className="sub">{a.body}</span></span>
          <button type="button" className="btn gh sm" aria-label="Dismiss announcement" onClick={() => close(a.id)}><Icon name="x" size={14} /></button>
        </div>
      ))}
    </div>
  );
}
