'use client';

// AI tool usage (prototype pAIUsage): which AI tools the team uses, for how
// long, and which tools are approved or blocked. Monitoring only: the desktop
// app sends the tool and the seconds, never prompts, answers or titles.
// The prototype's "Est. time saved" is a Pulse AI estimate (Phase 8), so this
// page shows the recorded AI time instead.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore } from '@/store/auth';
import { useAccess } from '@/lib/useAccess';
import { NoAccess } from '@/components/NoAccess';
import { MigrationNote } from '@/components/portal';
import { Icon, Kpis, PageHead, Pill, Seg, Who, downloadText, hm, toCsv } from '@/components/ui';
import { AI_STATUS, useAiToolActions, type AiToolRow } from '@/components/AiToolsSettings';
import { fmtDay, type LocalePrefs } from '@/lib/format';

type Tool = AiToolRow & { people: number; seconds: number; prevSeconds: number };
type Person = {
  id: string; name: string; team: string | null; seconds: number; prevSeconds: number;
  tools: Array<{ id: string; name: string; seconds: number; prevSeconds: number }>;
};
type Data = {
  migrated: boolean;
  range: { key: string; from: string; to: string; prevFrom: string; prevTo: string; today: string };
  can: { c: boolean; u: boolean };
  tools: Tool[];
  people: Person[];
  teams: Array<{ id: string | null; name: string; active: number; users: number; pct: number }>;
  daily: Array<{ date: string; seconds: number }>;
  kpis: { peopleUsing: number; activePeople: number; approved: number; notReviewed: number; blocked: number; totalSeconds: number; prevTotalSeconds: number };
};

const RANGES = ['This week', 'Last week', 'Last 30 days'] as const;
type RangeLabel = typeof RANGES[number];
const RANGE_KEY: Record<RangeLabel, string> = { 'This week': 'week', 'Last week': 'lastweek', 'Last 30 days': '30d' };
const RANGE_SHORT: Record<RangeLabel, string> = { 'This week': 'this week', 'Last week': 'last week', 'Last 30 days': '30 days' };

const dur = (sec: number) => hm(Math.round(sec / 60));
const hours = (sec: number) => (sec / 3600).toFixed(2);

function Trend({ cur, prev }: { cur: number; prev: number }) {
  if (!prev && !cur) return <span className="note">—</span>;
  if (!prev) return <span className="mono" style={{ color: 'var(--ink2)' }}>New</span>;
  const pct = Math.round(((cur - prev) / prev) * 100);
  if (pct === 0) return <span className="mono" style={{ color: 'var(--ink2)' }}>0%</span>;
  return <span className="mono" style={{ color: pct > 0 ? 'var(--green)' : 'var(--danger)' }}>{pct > 0 ? '▲' : '▼'} {Math.abs(pct)}%</span>;
}

export default function AiUsagePage() {
  const { token } = useAuthStore();
  const { access, can, loading } = useAccess();
  const prefs: LocalePrefs = { dateFormat: access?.settings.dateFormat, clock24h: access?.settings.clock24h, weekStart: access?.settings.weekStart };
  const [range, setRange] = useState<RangeLabel>('This week');
  const [toolFilter, setToolFilter] = useState<string | null>(null);
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    if (!token) return;
    try {
      setData(await apiFetch<Data>(`/api/ai-usage?range=${RANGE_KEY[range]}`, { token, expect: 'json' }));
      setError('');
    } catch (e: any) { setError(e?.message || 'Couldn’t load AI tool usage'); }
  }, [token, range]);
  useEffect(() => { void load(); }, [load]);
  const act = useAiToolActions(load);

  const filtered = useMemo(() => {
    if (!data) return [];
    if (!toolFilter) return data.people;
    return data.people
      .filter((p) => p.tools.some((t) => t.id === toolFilter))
      .map((p) => {
        const t = p.tools.find((x) => x.id === toolFilter)!;
        return { ...p, seconds: t.seconds, prevSeconds: t.prevSeconds };
      })
      .sort((a, b) => b.seconds - a.seconds);
  }, [data, toolFilter]);

  if (!loading && !can('aiusage', 'r')) return <NoAccess module="aiusage" />;
  if (!data) return error ? <div className="card empty">{error}</div> : <div className="empty">Loading AI tool usage…</div>;

  const canU = data.can.u && can('aiusage', 'u');
  const canC = data.can.c && can('aiusage', 'c');
  const short = RANGE_SHORT[range];
  const k = data.kpis;
  const filterTool = toolFilter ? data.tools.find((t) => t.id === toolFilter) : null;
  const maxDay = Math.max(1, ...data.daily.map((d) => d.seconds));
  const many = data.daily.length > 10;

  const exportCsv = () => downloadText(`ai-tool-usage-${data.range.from}-to-${data.range.to}.csv`, toCsv([
    ['Period', `${data.range.from} to ${data.range.to}`], [],
    ['Tool', 'Websites', 'Status', 'People', 'Hours', 'Previous period hours'],
    ...data.tools.map((t) => [t.name, t.domains.join(' '), AI_STATUS[t.status][0], t.people, hours(t.seconds), hours(t.prevSeconds)]),
    [],
    ['Person', 'Team', 'Tools used', 'Hours', 'Previous period hours'],
    ...data.people.map((p) => [p.name, p.team || '', p.tools.filter((t) => t.seconds > 0).map((t) => t.name).join('; '), hours(p.seconds), hours(p.prevSeconds)]),
    [],
    ['Shift date', 'Hours'],
    ...data.daily.map((d) => [d.date, hours(d.seconds)]),
  ]));

  return (
    <>
      <PageHead sub={<>Which AI tools your team uses · prompts are never captured · {fmtDay(data.range.from, prefs, { short: true })} – {fmtDay(data.range.to, prefs, { short: true })}</>} title="AI tool usage"
        right={<>
          <Seg options={RANGES} value={range} onChange={setRange} label="Period" />
          <button type="button" className="btn" onClick={exportCsv} disabled={!data.migrated}><Icon name="download" size={14} />Export</button>
          {canC && data.migrated && <button type="button" className="btn p" onClick={act.add}><Icon name="plus" size={14} color="#0C0F14" />Add tool</button>}
        </>} />
      {!data.migrated && <MigrationNote file="migrations/20261212_insights.sql" />}
      <Kpis items={[
        { label: 'People using AI', value: `${k.peopleUsing}/${k.activePeople}` },
        { label: 'Approved tools', value: k.approved, valueColor: 'var(--green)' },
        { label: 'Not reviewed', value: k.notReviewed, valueColor: 'var(--amber)' },
        { label: `AI time · ${short}`, value: dur(k.totalSeconds), delta: <>{k.prevTotalSeconds ? <Trend cur={k.totalSeconds} prev={k.prevTotalSeconds} /> : 'No earlier data'} vs previous period</> },
      ]} />

      <div className="grid">
        <section className="card span2">
          <div className="scroll">
            <table className="stack">
              <thead><tr>
                <th>Tool</th><th>Status</th><th style={{ textAlign: 'right' }}>People</th>
                <th style={{ textAlign: 'right' }}>Time {short}</th><th><span className="sr">Actions</span></th>
              </tr></thead>
              <tbody>
                {data.tools.map((t) => (
                  <tr key={t.id}>
                    <td data-l="Tool">
                      <button type="button" className="btn gh sm" style={{ padding: 0, height: 'auto', fontWeight: 500 }} aria-pressed={toolFilter === t.id}
                        title="Show who uses this tool" onClick={() => setToolFilter(toolFilter === t.id ? null : t.id)}>
                        {t.name}{toolFilter === t.id && <Icon name="check" size={12} />}
                      </button>
                      <div className="mono note">{t.domains.join(', ') || '—'}</div>
                    </td>
                    <td data-l="Status"><Pill tone={AI_STATUS[t.status][1]}>{AI_STATUS[t.status][0]}</Pill></td>
                    <td data-l="People" className="mono" style={{ textAlign: 'right' }}>{t.people}</td>
                    <td data-l="Time" className="mono" style={{ textAlign: 'right' }}>{dur(t.seconds)}</td>
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      {canU && t.status !== 'approved' && <button type="button" className="btn sm" onClick={() => act.setStatus(t, 'approved')}>Approve</button>}{' '}
                      {canU && (t.status !== 'blocked'
                        ? <button type="button" className="btn sm d" onClick={() => act.setStatus(t, 'blocked')}>Block</button>
                        : <button type="button" className="btn sm" onClick={() => act.setStatus(t, 'not_reviewed')}>Unblock</button>)}
                    </td>
                  </tr>
                ))}
                {!data.tools.length && <tr><td colSpan={5}><div className="empty">{data.migrated ? 'No AI tools on the list yet.' : 'The AI tool list appears once the migration is applied.'}</div></td></tr>}
              </tbody>
            </table>
          </div>
        </section>
        <section className="card pad" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <h2>Adoption by team</h2>
          {data.teams.map((t) => (
            <div key={t.id || 'none'}>
              <div className="row" style={{ justifyContent: 'space-between', fontSize: 13 }}>
                <span>{t.name}</span><span className="mono" title={`${t.users} of ${t.active} people`}>{t.pct}%</span>
              </div>
              <div className="bar" style={{ width: '100%', height: 7, marginTop: 5 }} role="img" aria-label={`${t.name}: ${t.pct}%`}><i style={{ width: `${t.pct}%` }} /></div>
            </div>
          ))}
          {!data.teams.length && <div className="empty">No active tracked people.</div>}
          <div className="note">Only tool names and time are recorded. HourKeepr never reads prompts or answers.</div>
        </section>
      </div>

      <section className="card pad" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <h2>Daily AI time</h2>
          <span className="sub">{dur(k.totalSeconds)} in total · by shift date</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'flex-end', gap: many ? 4 : 12, height: 160, borderBottom: '1px solid var(--line)' }}>
          {data.daily.map((d) => (
            <div key={d.date} style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'flex-end', height: '100%', gap: 6 }}
              title={`${fmtDay(d.date, prefs, { short: true })}: ${dur(d.seconds)}`}>
              {!many && <span className="mono" style={{ fontSize: 11.5, color: 'var(--ink2)' }}>{d.seconds ? dur(d.seconds) : ''}</span>}
              <div style={{ width: '100%', maxWidth: 56, height: d.seconds ? Math.max(4, Math.round((d.seconds / maxDay) * 120)) : 2, background: d.seconds ? 'var(--lime)' : 'var(--line2)', borderRadius: '8px 8px 3px 3px' }} />
            </div>
          ))}
        </div>
        <div style={{ display: 'flex', gap: many ? 4 : 12, marginTop: -4 }}>
          {data.daily.map((d, i) => (
            <div key={d.date} style={{ flex: 1, textAlign: 'center', fontSize: 11.5, color: 'var(--ink2)', whiteSpace: 'nowrap', overflow: 'visible' }}>
              {!many ? fmtDay(d.date, prefs, { short: true }).replace(/ \S+$/, '') : i % 5 === 0 ? fmtDay(d.date, prefs, { short: true, weekday: false }) : ''}
            </div>
          ))}
        </div>
      </section>

      <section className="card">
        <div className="hd">
          <h2>{filterTool ? `People using ${filterTool.name}` : 'By person'}</h2>
          {filterTool
            ? <button type="button" className="btn sm" onClick={() => setToolFilter(null)}><Icon name="x" size={12} />All tools</button>
            : <span className="note">Click a tool to see who uses it</span>}
        </div>
        <div className="scroll">
          <table className="stack">
            <thead><tr>
              <th>Person</th><th>Team</th><th>Tools used</th>
              <th style={{ textAlign: 'right' }}>{filterTool ? filterTool.name : 'Total time'}</th>
              <th style={{ textAlign: 'right' }}>vs previous</th>
            </tr></thead>
            <tbody>
              {filtered.map((p) => (
                <tr key={p.id}>
                  <td data-l="Person"><Who name={p.name} /></td>
                  <td data-l="Team" className="sub">{p.team || '—'}</td>
                  <td data-l="Tools">
                    <div className="row" style={{ gap: 4 }}>
                      {p.tools.filter((t) => t.seconds > 0).map((t) => (
                        <span key={t.id} className={`pill ${t.id === toolFilter ? 'l' : 'n'}`} title={dur(t.seconds)}>{t.name}</span>
                      ))}
                      {!p.tools.some((t) => t.seconds > 0) && <span className="note">None this period</span>}
                    </div>
                  </td>
                  <td data-l="Time" className="mono" style={{ textAlign: 'right' }}>{dur(p.seconds)}</td>
                  <td data-l="Trend" style={{ textAlign: 'right' }}><Trend cur={p.seconds} prev={p.prevSeconds} /></td>
                </tr>
              ))}
              {!filtered.length && <tr><td colSpan={5}><div className="empty">{filterTool ? `Nobody used ${filterTool.name} in this period.` : 'No AI tool use recorded in this period.'}</div></td></tr>}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}
