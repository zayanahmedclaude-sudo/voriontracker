'use client';

// Live recordings: clips recorded from the Live view ("Record clip"), played
// back on this page.

import { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore } from '@/store/auth';
import { isAgentTrackedRole, normalizeRole } from '@/lib/roles';
import { useAccess } from '@/lib/useAccess';
import { useTimeDisplay } from '@/lib/useTimeDisplay';
import { zoneShort } from '@/lib/format';
import { Icon, PageHead, useUI } from '@/components/ui';

type Rec = { key: string; url: string; employeeId: string; userName: string; startedAt: string; durationSec: number | null; size: number };

const dur = (s: number | null) => (s == null ? '—' : s >= 3600 ? `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`);
const mb = (b: number) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);

function RecordingsInner() {
  const { token } = useAuthStore();
  const params = useSearchParams();
  const { modal, toast } = useUI();
  const { can } = useAccess();
  const canDelete = can('live', 'c');
  const td = useTimeDisplay();
  const [users, setUsers] = useState<Array<{ id: string; name: string }>>([]);
  const [userId, setUserId] = useState(params.get('userId') || '');
  const [recs, setRecs] = useState<Rec[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [playing, setPlaying] = useState<Rec | null>(null);

  useEffect(() => {
    if (!token) return;
    apiFetch<any[]>('/api/users', { token, expect: 'json' })
      .then((data) => setUsers((Array.isArray(data) ? data : [])
        .filter((u) => isAgentTrackedRole(normalizeRole(u.role)))
        .map((u) => ({ id: String(u.id), name: u.name || u.full_name || u.email }))
        .sort((a, b) => a.name.localeCompare(b.name))))
      .catch(() => setUsers([]));
  }, [token]);

  const load = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    setError('');
    try {
      const q = userId ? `?userId=${encodeURIComponent(userId)}` : '';
      const data = await apiFetch<Rec[]>(`/api/live-recordings${q}`, { token, expect: 'json' });
      setRecs(Array.isArray(data) ? data : []);
    } catch (e: any) {
      setError(e?.message || 'Couldn’t load recordings');
      setRecs([]);
    } finally {
      setLoading(false);
    }
  }, [token, userId]);
  useEffect(() => { void load(); }, [load]);

  // Esc closes the player.
  useEffect(() => {
    if (!playing) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setPlaying(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [playing]);

  const total = useMemo(() => recs.reduce((a, r) => a + (r.durationSec || 0), 0), [recs]);

  const remove = (r: Rec) => modal({
    title: 'Delete recording?',
    body: <p className="sub" style={{ margin: 0 }}>{r.userName} · {td.dateTime(r.startedAt)}. This can’t be undone.</p>,
    ok: 'Delete',
    onOk: async () => {
      try {
        await apiFetch('/api/live-recordings', { token: token || undefined, method: 'DELETE', expect: 'json', body: JSON.stringify({ key: r.key }) });
        setRecs((cur) => cur.filter((x) => x.key !== r.key));
        if (playing?.key === r.key) setPlaying(null);
        toast('Recording deleted');
      } catch (e: any) { toast(e?.message || 'Couldn’t delete the recording', 'warn'); return false; }
    },
  });

  const who = userId ? users.find((u) => u.id === userId)?.name || 'One person' : 'Everyone';

  return (
    <>
      <PageHead
        sub={`${who} · ${recs.length} recording${recs.length === 1 ? '' : 's'}${total ? ` · ${dur(total)} total` : ''}`}
        title="Live recordings"
        right={(
          <div className="row">
            <label htmlFor="recemp" className="sr">Employee</label>
            <select id="recemp" className="in" value={userId} onChange={(e) => setUserId(e.target.value)}>
              <option value="">Everyone</option>
              {users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
            </select>
            <button type="button" className="btn" onClick={() => void load()}><Icon name="refresh" size={14} />Refresh</button>
          </div>
        )}
      />

      {playing && (
        <section className="card" style={{ overflow: 'hidden' }}>
          <div className="row pad" style={{ justifyContent: 'space-between', paddingBottom: 10 }}>
            <div>
              <b style={{ fontWeight: 600 }}>{playing.userName}</b>{' '}
              <span className="note">{td.dateTime(playing.startedAt)} {zoneShort(td.zone)} · {dur(playing.durationSec)}</span>
            </div>
            <div className="row">
              <a className="btn sm" href={playing.url} download><Icon name="download" size={13} />Download</a>
              <button type="button" className="btn sm" aria-label="Close player" onClick={() => setPlaying(null)}><Icon name="x" size={13} /></button>
            </div>
          </div>
          <video key={playing.key} src={playing.url} controls autoPlay playsInline
            style={{ width: '100%', maxHeight: '72vh', display: 'block', background: '#000' }} />
        </section>
      )}

      {error && <div className="card empty" style={{ color: 'var(--danger)' }}>{error}</div>}

      <section className="card">
        <div className="list">
          {loading ? <div className="empty">Loading recordings…</div> : recs.length ? recs.map((r) => (
            <div className="li" key={r.key} style={playing?.key === r.key ? { background: 'rgba(212,246,90,.05)' } : undefined}>
              <button type="button" className="btn sm p" aria-label={`Play recording of ${r.userName} from ${td.dateTime(r.startedAt)}`} onClick={() => setPlaying(r)}>
                <Icon name="live" size={13} />Play
              </button>
              <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                <b style={{ fontWeight: 600 }}>{r.userName}</b>
                <span className="note">{td.dateTime(r.startedAt)} {zoneShort(td.zone)}</span>
              </div>
              <span className="mono note" style={{ minWidth: 56, textAlign: 'right' }}>{dur(r.durationSec)}</span>
              <span className="mono note" style={{ minWidth: 64, textAlign: 'right' }}>{mb(r.size)}</span>
              {canDelete && (
                <button type="button" className="btn sm gh" aria-label="Delete recording" onClick={() => remove(r)}><Icon name="trash" size={13} /></button>
              )}
            </div>
          )) : (
            <div className="empty">No recordings yet. Open a live view and press “Record clip”; when you stop, the clip is saved here.</div>
          )}
        </div>
      </section>
    </>
  );
}

export default function RecordingsPage() {
  return <Suspense fallback={<div className="empty">Loading recordings…</div>}><RecordingsInner /></Suspense>;
}
