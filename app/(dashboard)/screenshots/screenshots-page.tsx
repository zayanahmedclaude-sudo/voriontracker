'use client';

// Screenshots (prototype pShots). The plain-language "Pulse" search becomes
// a search by app or window title; AI search arrives in the AI phase.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { apiFetch } from '@/lib/api-client';
import { workspaceTimeZone } from '@/lib/shifts';
import { canCreateScreenshotFlags, canSendFlagReports, isAgentTrackedRole, normalizeRole } from '@/lib/roles';
import { useAuthStore } from '@/store/auth';
import { useAccess } from '@/lib/useAccess';
import { useTimeDisplay } from '@/lib/useTimeDisplay';
import { csvTimestamp, localDate, zoneShort } from '@/lib/format';
import { Icon, downloadText, toCsv, useUI, type Tone } from '@/components/ui';
import { Lightbox } from '@/components/Lightbox';

const PER_PAGE = 24;
const BLUR_KEY = 'hourkeepr-privacy-blur';

type Shot = {
  id: string; employee_id?: string; user_name?: string; captured_at: string; active_app?: string | null;
  activity_pct?: number | null; thumbnail_url?: string | null; file_url?: string | null; storageExpired?: boolean;
  capture_context?: string | null; flagged?: boolean;
};

const dateIn = (d = new Date()) => {
  const v: Record<string, string> = {};
  for (const p of new Intl.DateTimeFormat('en-CA', { timeZone: workspaceTimeZone(), year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d)) {
    if (p.type !== 'literal') v[p.type] = p.value;
  }
  return `${v.year}-${v.month}-${v.day}`;
};

function category(s: Shot): [string, Tone] {
  if (s.capture_context === 'device_background') return ['No session', 'n'];
  const a = Number(s.activity_pct) || 0;
  if (a === 0) return ['Idle', 'n'];
  if (a < 30) return ['Low activity', 'a'];
  return ['Work', 'l'];
}

export default function ScreenshotsPage() {
  const { token, user } = useAuthStore();
  const router = useRouter();
  const params = useSearchParams();
  const { modal, closeModal, toast } = useUI();
  const role = normalizeRole(user?.role);
  const isClient = role === 'client';
  const canFlag = canCreateScreenshotFlags(role);
  const canEmail = canSendFlagReports(role);
  const td = useTimeDisplay();
  // Times show in the chosen display zone, with "+1" / "−1" when that falls on another day than the selected (workspace) day.
  const timeOf = (iso: string) => {
    const n = Math.round((Date.parse(localDate(iso, td.zone)) - Date.parse(date)) / 86_400_000);
    return `${td.time(iso)}${n > 0 ? ` +${n}` : n < 0 ? ` −${-n}` : ''}`;
  };

  const [users, setUsers] = useState<Array<{ id: string; name: string }>>([]);
  const [userId, setUserId] = useState(params.get('userId') || '');
  const [date, setDate] = useState(dateIn());
  const [timeFrom, setTimeFrom] = useState('');
  const [timeTo, setTimeTo] = useState('');
  const [q, setQ] = useState('');
  const [app, setApp] = useState('');
  const [shots, setShots] = useState<Shot[]>([]);
  const [loading, setLoading] = useState(true);
  const [more, setMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [error, setError] = useState('');
  const [blur, setBlur] = useState(true);
  const [full, setFull] = useState<{ src: string; alt: string } | null>(null);
  const closeFull = useCallback(() => setFull(null), []);

  // When the workspace or this role says "blur sensitive data", every visit
  // starts blurred; otherwise the viewer's last choice is remembered.
  const { access } = useAccess();
  const blurRequired = !!access?.settings.blurScreenshots;
  useEffect(() => {
    if (blurRequired) { setBlur(true); return; }
    try { setBlur(localStorage.getItem(BLUR_KEY) !== '0'); } catch { /* default on */ }
  }, [blurRequired]);
  const toggleBlur = () => {
    const next = !blur;
    setBlur(next);
    try { localStorage.setItem(BLUR_KEY, next ? '1' : '0'); } catch { /* ignore */ }
    toast(next ? 'Privacy blur on' : blurRequired ? 'Privacy blur off for this visit' : 'Privacy blur off');
  };

  useEffect(() => {
    if (!token) return;
    apiFetch<any[]>('/api/users', { token, expect: 'json' })
      .then((data) => {
        const list = (Array.isArray(data) ? data : [])
          .filter((u) => isAgentTrackedRole(normalizeRole(u.role)))
          .map((u) => ({ id: String(u.id), name: u.name || u.full_name || u.email }))
          .sort((a, b) => a.name.localeCompare(b.name));
        setUsers(list);
        if (isClient && list.length === 1) setUserId((c) => c || list[0].id);
      })
      .catch(() => setUsers([]));
  }, [token, isClient]);

  const load = useCallback(async (before?: string) => {
    if (!token) return;
    if (before) setMore(true); else setLoading(true);
    setError('');
    const p = new URLSearchParams({ limit: String(PER_PAGE + 1), dateFrom: date, dateTo: date, tz: workspaceTimeZone() });
    if (userId) p.set('userId', userId);
    if (timeFrom) { p.set('timeFrom', timeFrom); p.set('timeTo', timeTo || '23:59'); } else if (timeTo) { p.set('timeFrom', '00:00'); p.set('timeTo', timeTo); }
    if (app) p.set('activeApp', app);
    if (before) p.set('before', before);
    try {
      const data = await apiFetch<Shot[]>(`/api/screenshots?${p}`, { token, expect: 'json' });
      const page = Array.isArray(data) ? data.slice(0, PER_PAGE) : [];
      setHasMore(Array.isArray(data) && data.length > PER_PAGE);
      setShots((cur) => {
        if (!before) return page;
        const seen = new Set(cur.map((s) => s.id));
        return [...cur, ...page.filter((s) => !seen.has(s.id))];
      });
    } catch (e: any) {
      setError(e?.message || 'Couldn’t load screenshots');
      if (!before) setShots([]);
    } finally {
      setLoading(false);
      setMore(false);
    }
  }, [token, date, userId, timeFrom, timeTo, app]);

  useEffect(() => { void load(); }, [load]);

  const stats = useMemo(() => {
    const acts = shots.map((s) => Number(s.activity_pct) || 0);
    return {
      work: shots.filter((s) => category(s)[0] === 'Work').length,
      low: shots.filter((s) => category(s)[0] === 'Low activity').length,
      idle: shots.filter((s) => category(s)[0] === 'Idle').length,
      avg: acts.length ? Math.round(acts.reduce((a, v) => a + v, 0) / acts.length) : null,
    };
  }, [shots]);

  const flag = (s: Shot) => {
    if (!token || !s.employee_id) return;
    modal({
      title: 'Flag for review',
      body: (
        <>
          <p className="sub" style={{ margin: 0 }}>{s.user_name} · {td.dateTime(s.captured_at)} {zoneShort(td.zone)}</p>
          <div className="fld">
            <label htmlFor="fl-note">What’s the concern?</label>
            <textarea id="fl-note" className="in" name="comment" rows={4} placeholder="What was on screen and why it matters" />
          </div>
          {canEmail && (
            <>
              <label className="row" style={{ gap: 8, fontSize: 13 }}>
                <input type="checkbox" name="sendReport" style={{ accentColor: 'var(--lime)' }} /> Also email a report
              </label>
              <div className="fld"><label htmlFor="fl-to">To (comma separated, only if emailing)</label><input id="fl-to" className="in" name="to" /></div>
              <div className="fld"><label htmlFor="fl-cc">CC (optional)</label><input id="fl-cc" className="in" name="cc" /></div>
              <div className="fld"><label htmlFor="fl-pdf">Attach PDF (optional)</label><input id="fl-pdf" type="file" accept="application/pdf" className="in" style={{ paddingTop: 7 }} /></div>
            </>
          )}
        </>
      ),
      ok: 'Add to review queue',
      onOk: async (v) => {
        const comment = String(v.comment || '');
        if (!comment) { toast('Add a note so the reviewer knows why', 'warn'); return false; }
        const fd = new FormData();
        fd.append('screenshotId', s.id);
        fd.append('comment', comment);
        fd.append('sendReport', String(!!v.sendReport && canEmail));
        if (v.to) fd.append('to', String(v.to));
        if (v.cc) fd.append('cc', String(v.cc));
        const pdf = (document.getElementById('fl-pdf') as HTMLInputElement | null)?.files?.[0];
        if (pdf) fd.append('pdf', pdf);
        try {
          const res = await apiFetch<any>('/api/screenshot-flags', { token, method: 'POST', body: fd, expect: 'json' });
          setShots((cur) => cur.map((x) => x.id === s.id ? { ...x, flagged: true } : x));
          toast(res?.warning || 'Added to the review queue', res?.warning ? 'warn' : undefined);
        } catch (e: any) {
          toast(e?.message || 'Couldn’t save the flag', 'warn');
          return false;
        }
      },
    });
  };

  const open = async (s: Shot) => {
    if (!token || s.storageExpired) return;
    let url = s.file_url || '';
    if (!url) {
      try {
        const d = await apiFetch<{ file_url?: string }>(`/api/screenshots/${encodeURIComponent(s.id)}`, { token, expect: 'json' });
        url = d.file_url || '';
        if (url) setShots((cur) => cur.map((x) => x.id === s.id ? { ...x, file_url: url } : x));
      } catch { /* handled below */ }
    }
    if (!url) { toast('Couldn’t load this screenshot', 'warn'); return; }
    const [cat, tone] = category(s);
    modal({
      title: `${s.user_name || 'Screenshot'} · ${timeOf(s.captured_at)}`,
      body: (
        <>
          <div className="scr" style={{ borderRadius: 10, aspectRatio: 'auto', padding: 0 }}>
            <img src={url} alt={`Screenshot from ${s.user_name} at ${timeOf(s.captured_at)}`} title="Click to view full screen"
              onClick={() => setFull({ src: url, alt: `${s.user_name || 'Screenshot'} · ${timeOf(s.captured_at)} · ${s.active_app || 'Unknown app'}` })}
              style={{ width: '100%', display: 'block', cursor: 'zoom-in', filter: blur ? 'blur(6px)' : 'none' }} />
            <span className={`tag ${tone}`} style={{ top: 10, left: 10 }}>{cat}</span>
          </div>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <span>{s.active_app || 'Unknown app'}</span>
            <span className="mono">{Number(s.activity_pct) || 0}% active</span>
          </div>
          {blur && <div className="note">Privacy blur is on. Turn it off from the page header to see details.</div>}
        </>
      ),
      foot: (
        <>
          {canFlag && !s.flagged && <button type="button" className="btn" onClick={() => { closeModal(); flag(s); }}><Icon name="flag" size={14} />Flag for review</button>}
          <button type="button" className="btn" onClick={() => setFull({ src: url, alt: `${s.user_name || 'Screenshot'} · ${timeOf(s.captured_at)} · ${s.active_app || 'Unknown app'}` })}>Open full size</button>
          <button type="button" className="btn p" onClick={closeModal}>Close</button>
        </>
      ),
    });
  };

  const exportList = () => {
    downloadText(`screenshots-${date}.csv`, toCsv([
      ['Employee', 'Captured', 'Application', 'Activity %', 'Category', 'Flagged', 'Captured (local)', 'Time zone'],
      ...shots.map((s) => [s.user_name, csvTimestamp(s.captured_at), s.active_app, Number(s.activity_pct) || 0, category(s)[0], s.flagged ? 'yes' : '', td.dateTime(s.captured_at), td.zone]),
    ]));
    toast(`Exported ${shots.length} rows`);
  };

  const who = userId ? users.find((u) => u.id === userId)?.name || 'One person' : isClient ? 'All assigned people' : 'Everyone';
  const dayText = td.day(date, { weekday: true, short: true });

  return (
    <>
      <div className="ph">
        <div><div className="sub">{who} · {dayText} · {shots.length}{hasMore ? '+' : ''} captures</div><h1>Screenshots</h1></div>
        <div className="row">
          <label htmlFor="shotemp" className="sr">Employee</label>
          <select id="shotemp" className="in" value={userId} onChange={(e) => setUserId(e.target.value)}>
            <option value="">{isClient ? 'All assigned people' : 'Everyone'}</option>
            {users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select>
          <button type="button" className="btn" role="switch" aria-checked={blur} onClick={toggleBlur}>
            <span className={`sw ${blur ? 'on' : ''}`} style={{ width: 30, height: 18, padding: 2 }}><i style={{ width: 14, height: 14 }} /></span>Privacy blur
          </button>
          <button type="button" className="btn" disabled={!shots.length} onClick={exportList}><Icon name="download" size={14} />Export list</button>
        </div>
      </div>

      <section className="card" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>
        <form className="row" style={{ flexWrap: 'nowrap', background: 'var(--bg)', border: '1px solid var(--line2)', borderRadius: 12, padding: '0 8px 0 14px' }}
          onSubmit={(e) => { e.preventDefault(); setApp(q.trim()); }}>
          <Icon name="search" size={16} color="var(--mute)" />
          <label htmlFor="shotq" className="sr">Search screenshots by app or window</label>
          <input id="shotq" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search by app or window title, e.g. “Excel” or “YouTube”"
            style={{ flex: 1, height: 46, border: 0, background: 'none', outline: 'none', color: 'var(--ink)', fontSize: 14.5 }} />
          <button type="submit" className="btn sm p">Search</button>
          {app && <button type="button" className="btn sm" onClick={() => { setQ(''); setApp(''); }}>Clear</button>}
        </form>
        <div className="row" style={{ gap: 8 }}>
          <label className="note" htmlFor="sh-date">Day</label>
          <input id="sh-date" type="date" className="in" style={{ height: 32 }} value={date} max={dateIn()} onChange={(e) => e.target.value && setDate(e.target.value)} />
          <label className="note" htmlFor="sh-from">From</label>
          <input id="sh-from" type="time" className="in" style={{ height: 32 }} value={timeFrom} onChange={(e) => setTimeFrom(e.target.value)} />
          <label className="note" htmlFor="sh-to">To</label>
          <input id="sh-to" type="time" className="in" style={{ height: 32 }} value={timeTo} onChange={(e) => setTimeTo(e.target.value)} />
          <span className="note mono" title={`Day and From/To follow the workspace zone, ${workspaceTimeZone()}`}>{zoneShort(workspaceTimeZone())}</span>
          {(timeFrom || timeTo) && <button type="button" className="btn sm gh" onClick={() => { setTimeFrom(''); setTimeTo(''); }}>Whole day</button>}
        </div>
      </section>

      <div className="kpis">
        <div className="kpi"><div className="l">Work</div><div className="v" style={{ color: 'var(--lime)' }}>{stats.work}</div></div>
        <div className="kpi"><div className="l">Low activity</div><div className="v" style={{ color: stats.low ? 'var(--amber)' : undefined }}>{stats.low}</div></div>
        <div className="kpi"><div className="l">Idle screens</div><div className="v">{stats.idle}</div></div>
        <div className="kpi"><div className="l">Avg activity</div><div className="v">{stats.avg == null ? '—' : `${stats.avg}%`}</div></div>
      </div>

      <div className="row" style={{ justifyContent: 'space-between' }}>
        <span className="sub">{app ? `${shots.length}${hasMore ? '+' : ''} matches for “${app}”` : `Showing ${shots.length}${hasMore ? ' (more available)' : ''}`}</span>
        <span className="note mono" title={`Times shown in ${td.zone}`}>{zoneShort(td.zone)}</span>
      </div>

      {error && <div className="card empty" style={{ color: 'var(--danger)' }}>{error}</div>}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(180px,1fr))', gap: 12 }}>
        {loading ? <div className="empty card">Loading screenshots…</div> : shots.length ? shots.map((s) => {
          const [cat, tone] = category(s);
          const a = Number(s.activity_pct) || 0;
          const img = s.thumbnail_url || s.file_url;
          return (
            <figure key={s.id} className="card" style={{ margin: 0, overflow: 'hidden', ...(s.flagged ? { borderColor: 'var(--red)' } : {}) }}>
              <div style={{ position: 'relative' }}>
                <button type="button" onClick={() => void open(s)} disabled={s.storageExpired}
                  style={{ display: 'block', width: '100%', border: 0, padding: 0, background: 'none' }}
                  aria-label={`Open screenshot from ${s.user_name} at ${timeOf(s.captured_at)}`}>
                  <div className="scr" style={{ padding: 0 }}>
                    {s.storageExpired || !img
                      ? <div className="note" style={{ flex: 1, display: 'grid', placeItems: 'center', padding: 10, textAlign: 'center' }}>{s.storageExpired ? 'Expired after 14 days' : 'Image unavailable'}</div>
                      : <img src={img} alt="" loading="lazy" decoding="async" style={{ width: '100%', height: '100%', objectFit: 'cover', filter: blur ? 'blur(3px)' : 'none' }} />}
                    <span className={`tag ${tone}`} style={{ top: 8, left: 8 }}>{cat}</span>
                  </div>
                </button>
                {canFlag && s.employee_id && !s.storageExpired && (
                  <button type="button" onClick={() => !s.flagged && flag(s)} aria-label={s.flagged ? 'Flagged for review' : 'Flag for review'} aria-pressed={!!s.flagged}
                    style={{ position: 'absolute', right: 6, bottom: 6, width: 28, height: 28, border: 0, borderRadius: 7, background: s.flagged ? 'var(--red)' : 'rgba(18,21,28,.9)', color: s.flagged ? '#0C0F14' : 'var(--ink)', display: 'grid', placeItems: 'center' }}>
                    <Icon name="flag" size={13} />
                  </button>
                )}
              </div>
              <figcaption style={{ padding: '9px 11px', display: 'flex', flexDirection: 'column', gap: 3 }}>
                <div className="row" style={{ justifyContent: 'space-between', fontSize: 12 }}>
                  <span className="mono">{timeOf(s.captured_at)}</span>
                  <span style={{ color: a < 40 ? 'var(--danger)' : a < 75 ? 'var(--amber)' : 'var(--lime)' }}>{a}%</span>
                </div>
                <div className="note" style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }} title={s.active_app || ''}>{s.active_app || 'Unknown app'}</div>
                {!userId && <div style={{ fontSize: 11.5, color: 'var(--ink2)' }}>{s.user_name}</div>}
              </figcaption>
            </figure>
          );
        }) : <div className="empty card">No captures match. Try another day, person or search.</div>}
      </div>

      {hasMore && shots.length > 0 && (
        <div className="row" style={{ justifyContent: 'center' }}>
          <button type="button" className="btn" disabled={more} onClick={() => { const c = shots[shots.length - 1]?.captured_at; if (c) void load(c); }}>
            {more ? 'Loading…' : 'Load more'}
          </button>
        </div>
      )}
      {canFlag && <div className="row"><button type="button" className="btn gh sm" onClick={() => router.push('/review')}>Open review queue <Icon name="arrow" size={13} /></button></div>}
      {full && <Lightbox src={full.src} alt={full.alt} blur={blur} onClose={closeFull} />}
    </>
  );
}
