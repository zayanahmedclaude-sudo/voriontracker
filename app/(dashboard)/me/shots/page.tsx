'use client';

// My screenshots with deletion requests (prototype pMeShots).

import { useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api-client';
import { Icon, PageHead, useUI } from '@/components/ui';
import { useTimeDisplay } from '@/lib/useTimeDisplay';
import { zoneShort } from '@/lib/format';
import { downloadMyData, longDate, timeIn, usePortal, type PortalSettings } from '@/components/portal';

type Shot = { id: string; captured_at: string; active_app: string | null; activity_pct: number | null; file_url: string | null; thumbnail_url: string | null; deleteRequest: string | null };
type Page = { date: string; rows: Shot[]; hasMore: boolean };
type Meta = { today: string; settings: PortalSettings; viewers: string[]; retentionDays: number; blurForMe: boolean };

const addDays = (date: string, n: number) => {
  const d = new Date(date + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

function tag(s: Shot): [string, string] {
  const a = Number(s.activity_pct);
  if (s.activity_pct == null) return ['Capture', 'n'];
  if (a === 0) return ['Idle', 'n'];
  if (a < 30) return ['Low activity', 'a'];
  return ['Work', 'l'];
}

export default function MyShotsPage() {
  const meta = usePortal<Meta>('/api/me?view=privacy');
  const [date, setDate] = useState<string | null>(null);
  // Today's page loads alongside the header data instead of waiting for it.
  const [shown, setShown] = useState<string | null>(null);
  const day = date || shown || meta.data?.today || null;
  const [rows, setRows] = useState<Shot[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const { modal, closeModal, toast } = useUI();
  const token = meta.token;
  const td = useTimeDisplay();

  const load = async (before?: string) => {
    if (!token) return;
    const want = date || shown;
    setLoading(true);
    try {
      const p = await apiFetch<Page>(`/api/me/screenshots?${want ? `date=${want}&` : ''}limit=24${before ? `&before=${encodeURIComponent(before)}` : ''}`, { token, expect: 'json' });
      if (!date) setShown(p.date);
      setRows((cur) => (before ? [...cur, ...p.rows] : p.rows));
      setHasMore(p.hasMore);
      setError('');
    } catch (e: any) { setError(e?.message || 'Couldn’t load your screenshots'); }
    finally { setLoading(false); }
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { void load(); }, [date, token]);

  const tz = td.zone;
  const viewers = meta.data?.viewers || [];

  const open = (s: Shot) => modal({
    title: `${longDate(day || '', td.prefs)} · ${timeIn(s.captured_at, tz, td.prefs)}`,
    body: (
      <>
        {s.file_url ? <img src={s.file_url} alt={`Your screen at ${timeIn(s.captured_at, tz, td.prefs)}`} style={{ width: '100%', borderRadius: 10, display: 'block' }} /> : <div className="empty">This image is no longer stored.</div>}
        <div className="row" style={{ justifyContent: 'space-between' }}><span>{s.active_app || 'Unknown app'}</span><span className="mono">{s.activity_pct == null ? '' : `${s.activity_pct}% active`}</span></div>
      </>
    ),
    foot: <button type="button" className="btn p" onClick={closeModal}>Close</button>,
  });

  const requestDelete = (s: Shot) => modal({
    title: `Delete the ${timeIn(s.captured_at, tz, td.prefs)} screenshot?`,
    body: (
      <>
        <p className="sub" style={{ margin: 0 }}>Your admin gets a request to delete this capture. Tell them why (optional).</p>
        <div className="fld"><label htmlFor="dr-r">Reason</label><input id="dr-r" className="in" name="reason" placeholder="e.g. Personal banking page" /></div>
      </>
    ),
    ok: 'Send request',
    onOk: async (v) => {
      try {
        await apiFetch('/api/me/requests', { token: token || undefined, method: 'POST', expect: 'json', body: JSON.stringify({ kind: 'screenshot_delete', screenshotId: s.id, reason: v.reason || '' }) });
        setRows((cur) => cur.map((x) => (x.id === s.id ? { ...x, deleteRequest: 'pending' } : x)));
        toast('Deletion request sent');
      } catch (e: any) { toast(e?.message || 'Couldn’t send the request', 'warn'); return false; }
    },
  });

  const download = async () => {
    try { await downloadMyData(token); } catch (e: any) { toast(e?.message || 'Couldn’t prepare your data', 'warn'); }
  };

  return (
    <>
      <PageHead
        sub={`Only you${viewers.length ? `, ${viewers.join(', ')}` : ' and your admins'} can see these · kept for ${meta.data?.retentionDays ?? 14} days · times in ${zoneShort(tz)}`}
        title="My screenshots"
        right={<>
          {day && <>
            <button type="button" className="btn sm" aria-label="Previous day" onClick={() => setDate(addDays(day, -1))}>‹</button>
            <span className="note" style={{ minWidth: 92, textAlign: 'center' }}>{longDate(day, td.prefs)}</span>
            <button type="button" className="btn sm" aria-label="Next day" disabled={!!meta.data && day >= meta.data.today} onClick={() => setDate(addDays(day, 1))}>›</button>
          </>}
          <button type="button" className="btn" onClick={download}><Icon name="download" size={14} />Download my data</button>
        </>}
      />
      <div className="card row" style={{ gap: 12, padding: '12px 16px' }}>
        <Icon name="eye" size={16} color="#B7A2FF" />
        <span style={{ flex: 1, minWidth: 220, fontSize: 13 }}>See something private? Ask for it to be deleted. An admin reviews each request.</span>
      </div>
      {error ? <div className="empty card">{error}</div> : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(190px,1fr))', gap: 12 }}>
          {rows.map((s) => {
            const [label, tone] = tag(s);
            const img = s.thumbnail_url || s.file_url;
            return (
              <figure key={s.id} className="card" style={{ margin: 0, overflow: 'hidden', ...(s.deleteRequest === 'pending' ? { opacity: 0.6 } : {}) }}>
                <button type="button" onClick={() => open(s)} aria-label={`Open screenshot at ${timeIn(s.captured_at, tz, td.prefs)}`} style={{ display: 'block', width: '100%', border: 0, padding: 0, background: 'none' }}>
                  <div className="scr">
                    {img ? <img src={img} alt="" loading="lazy" decoding="async" style={{ width: '100%', height: '100%', objectFit: 'cover', filter: !meta.data || meta.data.blurForMe ? 'blur(3px)' : 'none' }} /> : <><div className="sb" /><div className="mn"><div className="t" style={{ width: '50%' }} /><div className="pn" /></div></>}
                    <span className={`tag ${tone}`} style={{ top: 8, left: 8 }}>{label}</span>
                  </div>
                </button>
                <figcaption style={{ padding: '9px 11px', display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <div className="row" style={{ justifyContent: 'space-between', fontSize: 12, flexWrap: 'nowrap' }}>
                    <span className="mono">{timeIn(s.captured_at, tz, td.prefs)}</span>
                    <span className="note" style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: 110 }}>{s.active_app || ''}</span>
                  </div>
                  {s.deleteRequest === 'pending' ? <span className="pill a">Deletion requested</span>
                    : s.deleteRequest === 'denied' ? <span className="pill r">Deletion not approved</span>
                    : <button type="button" className="btn sm" onClick={() => requestDelete(s)}>Request deletion</button>}
                </figcaption>
              </figure>
            );
          })}
          {!rows.length && !loading && <div className="empty card">No screenshots for this day.</div>}
        </div>
      )}
      {loading && <div className="empty">Loading…</div>}
      {hasMore && !loading && <button type="button" className="btn" style={{ alignSelf: 'center' }} onClick={() => load(rows[rows.length - 1]?.captured_at)}>Load more</button>}
    </>
  );
}
