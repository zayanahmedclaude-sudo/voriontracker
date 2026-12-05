'use client';

// Audit log (prototype pAudit). The Pulse "pattern worth a look" note
// becomes a simple rule: the same person exporting the same range twice
// within an hour is marked "Repeat". Bulk-export alerts come later.

import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore } from '@/store/auth';
import { normalizeRole } from '@/lib/roles';
import { Icon, downloadText, initials, toCsv } from '@/components/ui';
import { useTimeDisplay } from '@/lib/useTimeDisplay';
import { csvTimestamp, fmtDay, zoneShort, type LocalePrefs } from '@/lib/format';

type Item = {
  id: string; actorUserId: string | null; actorName: string | null; actorEmail: string | null; exportType: string;
  target: string | null; startDate: string | null; endDate: string | null; details: Record<string, any> | null; createdAt: string;
};

const LABEL: Record<string, string> = { timeline_daily_csv: 'Timeline daily CSV', timeline_range_csv: 'Timeline range CSV' };
const label = (t: string) => LABEL[t] || t.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
const range = (i: Item, prefs: LocalePrefs = {}) => i.startDate || i.endDate
  ? [i.startDate, i.endDate].filter(Boolean).map((d) => fmtDay(String(d), prefs)).join(' – ')
  : i.target || 'No date range';
const who = (i: Item) => i.actorName || i.actorEmail || 'Unknown user';

export default function AuditPage() {
  const td = useTimeDisplay();
  const when = (v: string) => td.dateTime(v);
  const router = useRouter();
  const { token, user } = useAuthStore();
  const canView = normalizeRole(user?.role) === 'superadmin';
  const [items, setItems] = useState<Item[]>([]);
  const [loading, setLoading] = useState(true);
  const [person, setPerson] = useState('Anyone');
  const [selId, setSelId] = useState('');

  useEffect(() => { if (user && !canView) router.replace('/home'); }, [canView, router, user]);
  useEffect(() => {
    if (!token || !canView) return;
    apiFetch<Item[]>('/api/export-access-logs?limit=150', { token, expect: 'json' })
      .then((d) => setItems(Array.isArray(d) ? d : []))
      .catch(() => setItems([]))
      .finally(() => setLoading(false));
  }, [token, canView]);

  // Same person, same type and range, within an hour of an earlier export.
  const repeats = useMemo(() => {
    const out = new Set<string>();
    const sorted = [...items].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    sorted.forEach((x, i) => {
      for (let j = i - 1; j >= 0; j--) {
        const y = sorted[j];
        if (new Date(x.createdAt).getTime() - new Date(y.createdAt).getTime() > 3_600_000) break;
        if (who(x) === who(y) && x.exportType === y.exportType && x.startDate === y.startDate && x.endDate === y.endDate) { out.add(x.id); break; }
      }
    });
    return out;
  }, [items]);

  const people = useMemo(() => ['Anyone', ...Array.from(new Set(items.map(who))).sort()], [items]);
  const list = items.filter((i) => person === 'Anyone' || who(i) === person);
  const sel = list.find((i) => i.id === selId) || list[0];

  if (!canView) return null;

  return (
    <>
      <div className="ph">
        <div><div className="sub">Every export, with who, when and what it covered</div><h1>Audit log</h1></div>
        <div className="row">
          <label htmlFor="auser" className="sr">User</label>
          <select id="auser" className="in" value={person} onChange={(e) => setPerson(e.target.value)}>
            {people.map((p) => <option key={p}>{p}</option>)}
          </select>
          <button type="button" className="btn" disabled={!items.length}
            onClick={() => downloadText('audit-log.csv', toCsv([['User', 'Email', 'Export', 'Covers', 'When', 'Details', 'When (local)', 'Time zone'], ...list.map((i) => [who(i), i.actorEmail, label(i.exportType), range(i, td.prefs), csvTimestamp(i.createdAt), JSON.stringify(i.details || {}), when(i.createdAt), td.zone])]))}>
            <Icon name="download" size={14} />Download log
          </button>
        </div>
      </div>

      {repeats.size > 0 && (
        <div className="card pad row" style={{ flexWrap: 'wrap', gap: 12 }}>
          <Icon name="alert" size={16} color="var(--warning)" />
          <span style={{ flex: 1, minWidth: 220, fontSize: 13.5 }}>
            <b style={{ fontWeight: 600 }}>{repeats.size} repeated {repeats.size === 1 ? 'export' : 'exports'}.</b>{' '}
            The same person exported the same range again within an hour. Usually a retry; worth a glance if it keeps happening.
          </span>
        </div>
      )}

      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%,260px),1fr))' }}>
        <section className="card span2" style={{ padding: '6px 0' }}>
          {loading ? <div className="empty">Loading…</div> : list.length ? list.map((i) => (
            <button key={i.id} type="button" className={`selbtn ${sel?.id === i.id ? 'on' : ''}`} onClick={() => setSelId(i.id)}>
              <span className="dot" style={{ background: repeats.has(i.id) ? 'var(--amber)' : 'var(--green)' }} />
              <span className="av">{initials(who(i))}</span>
              <span style={{ flex: 1 }}>
                <span style={{ fontSize: 13.5 }}><b style={{ fontWeight: 600 }}>{who(i)}</b> exported {label(i.exportType)}</span>
                <span className="note" style={{ display: 'block' }}>{range(i, td.prefs)}</span>
              </span>
              {repeats.has(i.id) && <span className="pill a">Repeat</span>}
              <span className="mono note">{when(i.createdAt)}</span>
            </button>
          )) : <div className="empty">No exports yet.</div>}
        </section>

        {sel && (
          <aside className="card pad" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div className="who">
              <span className="av" style={{ width: 40, height: 40 }}>{initials(who(sel))}</span>
              <span><b className="disp" style={{ fontSize: 17 }}>{who(sel)}</b><small>{label(sel.exportType)}</small></span>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '90px 1fr', rowGap: 8, fontSize: 13 }}>
              <span className="note">Covers</span><span>{range(sel, td.prefs)}</span>
              <span className="note">When</span><span>{when(sel.createdAt)} {zoneShort(td.zone)}</span>
              <span className="note">Scope</span><span>{String(sel.details?.scope || 'all') === 'all' ? 'All employees' : String(sel.details?.scope)}</span>
              <span className="note">Email</span><span>{sel.actorEmail || '—'}</span>
              <span className="note">Risk</span>
              <span style={{ color: repeats.has(sel.id) ? 'var(--amber)' : 'var(--green)' }}>{repeats.has(sel.id) ? 'Low · repeated export' : 'Low'}</span>
            </div>
            <div className="note">Payload</div>
            <pre className="mono" style={{ margin: 0, fontSize: 12, background: 'var(--bg)', border: '1px solid var(--line)', borderRadius: 8, padding: '10px 12px', color: 'var(--lime)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
              {JSON.stringify(sel.details || {}, null, 1)}
            </pre>
          </aside>
        )}
      </div>
    </>
  );
}
