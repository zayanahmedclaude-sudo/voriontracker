'use client';

// Activity integrity (prototype pIntegrity): runs of unusual input (mouse
// jigglers, auto-clickers, scripted input) found from the desktop app's input
// statistics, with the evidence, for a person to review. Explanations are
// plain rule-based text (lib/integrity.ts). Nothing here changes hours, pay
// or scores.

import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore } from '@/store/auth';
import { Icon, Kpis, PageHead, Pill, Seg, Avatar, useUI } from '@/components/ui';
import { MigrationNote } from '@/components/portal';
import { firstName } from '@/components/team';
import { useAccess } from '@/lib/useAccess';
import { useTimeDisplay } from '@/lib/useTimeDisplay';
import { zoneShort } from '@/lib/format';

type Stats = {
  start: string; end: string; score: number; signals: string[];
  activeSec: number; inputs: number; nonMoveInputs: number;
  intervals: { count: number; meanMs: number; cvPct: number; modeShare: number };
  cursor: { moves: number; distinct: number; spanPx: number; revisitShare: number };
  foregroundChanges: number; distinctApps: number; topApp: string | null; jigglers: string[];
};
type Evidence = {
  windows?: Stats[];
  rules?: Array<{ signal: string; text: string; windows: number }>;
  durationMin?: number; windowCount?: number; omittedWindows?: number;
  asks?: Array<{ at: string; by: string | null; byName: string | null }>;
};
type Flag = {
  id: string; employee: { id: string; name: string; team: string | null };
  startedAt: string; endedAt: string; signals: string[]; confidence: number; summary: string; evidence: Evidence;
  status: 'open' | 'cleared' | 'confirmed';
  reviewedBy: { id: string; name: string } | null; reviewedAt: string | null; reviewNote: string | null;
};
type Settings = { threshold: number; ignoreCalls: boolean; jigglerProcesses: string[] };
type Data = {
  migrated: boolean; can: { u: boolean }; settings: Settings;
  kpis: { open: number; clearedThisMonth: number; confirmedThisMonth: number; peopleFlagged: number };
  flags: Flag[];
};

const TABS = ['Open', 'Reviewed', 'All'] as const;
type Tab = typeof TABS[number];
const THRESHOLDS = [60, 70, 75, 80, 85, 90, 95];

export default function IntegrityPage() {
  const { token } = useAuthStore();
  const { can } = useAccess();
  const { modal, toast } = useUI();
  const td = useTimeDisplay();
  const [tab, setTab] = useState<Tab>('Open');
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState('');
  const [open, setOpen] = useState<Record<string, boolean>>({});

  const load = useCallback(async () => {
    if (!token) return;
    try {
      const d = await apiFetch<Data>(`/api/integrity?status=${tab.toLowerCase()}`, { token, expect: 'json' });
      setData(d);
      setError('');
    } catch (e: any) { setError(e?.message || 'Couldn’t load integrity flags'); }
  }, [token, tab]);
  useEffect(() => { void load(); }, [load]);

  const canReview = !!data?.can.u && can('integrity', 'u') && !!data?.migrated;
  const span = (f: Flag) => `${td.span(f.startedAt, f.endedAt)} ${zoneShort(td.zone, f.startedAt)}`;

  const send = async (method: 'PATCH' | 'PUT', body: object, done: string) => {
    try {
      await apiFetch('/api/integrity', { token: token || undefined, method, expect: 'json', body: JSON.stringify(body) });
      toast(done);
      await load();
      return true;
    } catch (e: any) { toast(e?.message || 'Couldn’t save', 'warn'); return false; }
  };

  const review = (f: Flag, status: 'cleared' | 'confirmed') => modal({
    title: status === 'cleared' ? `Looks fine: ${f.employee.name}` : `Confirm: ${f.employee.name}`,
    body: (
      <>
        <p className="sub" style={{ margin: 0 }}>
          {status === 'cleared'
            ? 'The flag is closed as a normal pattern. Nothing else changes.'
            : 'The flag is kept on record as confirmed for HR to follow up. Hours, pay and scores don’t change on their own.'}
        </p>
        <div className="fld"><label htmlFor="ig-note">Reviewer note (optional)</label>
          <textarea id="ig-note" className="in" name="note" rows={3} placeholder={status === 'cleared' ? 'e.g. On a call, presenting slides' : 'e.g. Admitted using a jiggler app'} /></div>
      </>
    ),
    ok: status === 'cleared' ? 'Looks fine' : 'Confirm',
    danger: status === 'confirmed',
    onOk: async (v) => ((await send('PATCH', { id: f.id, status, note: String(v.note || '') },
      status === 'cleared' ? `${f.employee.name}: cleared` : `${f.employee.name}: confirmed and kept for HR`)) ? undefined : false),
  });

  const reopen = (f: Flag) => void send('PATCH', { id: f.id, status: 'open' }, `${f.employee.name}: flag reopened`);

  const ask = (f: Flag) => modal({
    title: `Message ${f.employee.name}`,
    body: (
      <>
        <div className="fld"><label htmlFor="ig-to">To</label><input id="ig-to" className="in" value={f.employee.name} readOnly /></div>
        <div className="fld"><label htmlFor="ig-msg">Message</label>
          <textarea id="ig-msg" className="in" name="body" rows={4}
            defaultValue={`Hi ${firstName(f.employee.name)}, our system noticed unusual input between ${span(f)}. Could you tell us what you were working on? No problem if there’s a simple explanation.`} /></div>
        <div className="note">Sent as an in-app message on their computer and in their portal. They can reply.</div>
      </>
    ),
    ok: 'Send',
    onOk: async (v) => {
      const message = String(v.body || '');
      if (!message) { toast('Write a message first', 'warn'); return false; }
      return (await send('PATCH', { id: f.id, action: 'ask', message }, `Message sent to ${f.employee.name}`)) ? undefined : false;
    },
  });

  const sensitivity = () => {
    if (!data) return;
    const s = data.settings;
    const options = [...new Set([...THRESHOLDS, s.threshold])].sort((a, b) => a - b);
    modal({
      title: 'Integrity sensitivity',
      body: (
        <>
          <div className="fld"><label htmlFor="is-s">Flag input with confidence of at least</label>
            <select id="is-s" className="in" name="threshold" defaultValue={String(s.threshold)}>
              {options.map((t) => <option key={t} value={t}>{t}%</option>)}
            </select></div>
          <label className="row" style={{ gap: 8, fontSize: 13.5 }}>
            <input type="checkbox" name="ignoreCalls" defaultChecked={s.ignoreCalls} /> Ignore low input during calls and meetings
          </label>
          <div className="fld"><label htmlFor="is-j">Known jiggler and auto-clicker apps (process names, one per line)</label>
            <textarea id="is-j" className="in mono" name="jigglers" rows={6} defaultValue={s.jigglerProcesses.join('\n')} /></div>
          <div className="note">Higher numbers mean fewer, surer flags. The desktop app picks up a new app list within a few minutes.</div>
        </>
      ),
      ok: 'Save',
      onOk: async (v) => {
        const jigglerProcesses = String(v.jigglers || '').split(/\r?\n|,/).map((x) => x.trim().toLowerCase()).filter(Boolean);
        if (jigglerProcesses.length > 50) { toast('Keep the list to 50 names or fewer', 'warn'); return false; }
        return (await send('PUT', { threshold: Number(v.threshold), ignoreCalls: v.ignoreCalls === true, jigglerProcesses },
          `Integrity threshold set to ${v.threshold}%`)) ? undefined : false;
      },
    });
  };

  const k = data?.kpis;
  const flags = data?.flags || [];

  return (
    <>
      <PageHead sub="Unusual input patterns, for a human to review" title="Activity integrity"
        right={<>
          <Seg options={TABS} value={tab} onChange={setTab} label="Show" />
          {canReview && <button type="button" className="btn" onClick={sensitivity}><Icon name="menu" size={14} />Sensitivity</button>}
        </>} />

      {data && !data.migrated && <MigrationNote file="migrations/20261212_insights.sql" />}

      <div className="card pad row" style={{ gap: 12 }}>
        <Icon name="shield" size={16} />
        <span style={{ flex: 1, minWidth: 220, fontSize: 13.5 }}>
          <b style={{ fontWeight: 600 }}>Review, not judgment.</b> HourKeepr looks for mouse jigglers, auto-clickers and scripted input.
          {' '}It ignores calls and meetings when that option is on and never changes hours or scores on its own.
        </span>
      </div>

      {error && <div className="card empty" style={{ color: 'var(--danger)' }}>{error}</div>}

      <Kpis items={[
        { label: 'Open flags', value: k ? k.open : '–', valueColor: k?.open ? 'var(--amber)' : undefined },
        { label: 'Cleared this month', value: k ? k.clearedThisMonth : '–' },
        { label: 'Confirmed this month', value: k ? k.confirmedThisMonth : '–' },
        { label: 'People flagged', value: k ? k.peopleFlagged : '–', delta: 'this month' },
      ]} />

      <section className="card">
        <div className="hd"><h2>{tab === 'Open' ? 'Waiting for review' : tab === 'Reviewed' ? 'Reviewed' : 'All flags'}</h2>
          {data?.migrated && <span className="note">Flagged at {data.settings.threshold}% confidence or more</span>}</div>
        <div className="list">
          {!data ? <div className="empty">Loading…</div> : !flags.length ? (
            <div className="empty">{!data.migrated ? 'Flags appear here once the migration is applied and desktop apps send input statistics.'
              : tab === 'Open' ? 'Nothing to review. Input looks normal.' : 'Nothing here yet.'}</div>
          ) : flags.map((f) => {
            const ev = f.evidence || {};
            const expanded = !!open[f.id];
            const asks = ev.asks || [];
            return (
              <div key={f.id} className="li" style={{ alignItems: 'flex-start' }}>
                <Avatar name={f.employee.name} />
                <div style={{ flex: '1 1 260px', display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
                  <div><b style={{ fontWeight: 600 }}>{f.employee.name}</b>{f.employee.team && <span className="note"> · {f.employee.team}</span>}
                    {' · '}<span className="mono">{span(f)}</span> · confidence {f.confidence}</div>
                  <div className="sub">{f.summary}</div>
                  {f.status !== 'open' && (
                    <div className="note">
                      {f.status === 'cleared' ? 'Cleared' : 'Confirmed'}{f.reviewedBy ? ` by ${f.reviewedBy.name}` : ''}{f.reviewedAt ? `, ${td.dateTime(f.reviewedAt)}` : ''}
                      {f.reviewNote ? `: “${f.reviewNote}”` : ''}
                    </div>
                  )}
                  {asks.length > 0 && <div className="note">Asked {asks.length === 1 ? '' : `${asks.length} times, last `}{td.dateTime(asks[asks.length - 1].at)}{asks[asks.length - 1].byName ? ` by ${asks[asks.length - 1].byName}` : ''}</div>}
                  <div>
                    <button type="button" className="btn sm gh" aria-expanded={expanded} onClick={() => setOpen((o) => ({ ...o, [f.id]: !o[f.id] }))}>
                      <Icon name="chev" size={12} />{expanded ? 'Hide evidence' : 'Evidence'}
                    </button>
                  </div>
                  {expanded && <EvidenceView ev={ev} time={td.time} zone={zoneShort(td.zone, f.startedAt)} />}
                </div>
                {f.status === 'open' ? (canReview ? (
                  <>
                    <button type="button" className="btn sm" onClick={() => review(f, 'cleared')}>Looks fine</button>
                    <button type="button" className="btn sm" onClick={() => ask(f)}>Ask {firstName(f.employee.name)}</button>
                    <button type="button" className="btn sm d" onClick={() => review(f, 'confirmed')}>Confirm</button>
                  </>
                ) : <Pill tone="a">Open</Pill>) : (
                  <>
                    <Pill tone={f.status === 'cleared' ? 'g' : 'vv'}>{f.status === 'cleared' ? 'Resolved' : 'Escalated'}</Pill>
                    {canReview && <button type="button" className="btn sm gh" onClick={() => reopen(f)}>Reopen</button>}
                  </>
                )}
              </div>
            );
          })}
        </div>
      </section>
    </>
  );
}

const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

function EvidenceView({ ev, time, zone }: { ev: Evidence; time: (at: string) => string; zone: string }) {
  const windows = ev.windows || [];
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 6 }}>
      {!!ev.rules?.length && (
        <div>
          <div className="note" style={{ marginBottom: 4 }}>Why this was flagged</div>
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13 }}>
            {ev.rules.map((r) => <li key={r.signal}>{r.text} <span className="note">({r.windows} of {ev.windowCount ?? windows.length} windows)</span></li>)}
          </ul>
        </div>
      )}
      <div className="note">
        {ev.windowCount ?? windows.length} five-minute windows over {ev.durationMin ?? 0} minutes. Counts only: HourKeepr never records which keys were pressed or what was typed.
        {ev.omittedWindows ? ` ${ev.omittedWindows} middle windows are left out below.` : ''}
      </div>
      {windows.length > 0 && (
        <div className="card scroll">
          <table>
            <thead>
              <tr>
                <th>Time ({zone})</th><th>Score</th><th>Inputs</th><th>Keys/clicks</th><th>Gap mean</th><th>Variation</th>
                <th>Cursor travel</th><th>Window changes</th><th>Apps</th><th>Jiggler apps</th>
              </tr>
            </thead>
            <tbody>
              {windows.map((w) => (
                  <tr key={w.start}>
                    <td className="mono">{time(w.start)}–{time(w.end)}</td>
                    <td className="mono">{w.score}</td>
                    <td className="mono">{w.inputs}</td>
                    <td className="mono">{w.nonMoveInputs}</td>
                    <td className="mono">{w.intervals.count ? secs(w.intervals.meanMs) : '–'}</td>
                    <td className="mono">{w.intervals.count ? `${w.intervals.cvPct.toFixed(1)}%` : '–'}</td>
                    <td className="mono">{w.cursor.moves ? `${w.cursor.spanPx} px · ${w.cursor.moves} moves` : 'none'}</td>
                    <td className="mono">{w.foregroundChanges}</td>
                    <td>{w.distinctApps}{w.topApp ? <span className="note"> · {w.topApp}</span> : null}</td>
                    <td>{w.jigglers.length ? <Pill tone="r">{w.jigglers.join(', ')}</Pill> : <span className="note">none</span>}</td>
                  </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
