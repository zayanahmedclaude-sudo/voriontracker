'use client';

// My score (prototype pMeScore): how the score is worked out, flags, disputes
// and wellbeing. The "automated decisions" opt-out arrives with Pulse AI.

import { apiFetch } from '@/lib/api-client';
import { PageHead, hm, useUI } from '@/components/ui';
import { useTimeDisplay } from '@/lib/useTimeDisplay';
import { MigrationNote, usePortal, type EmployeeRequest } from '@/components/portal';

type Score = {
  score: number | null; daysWorked: number;
  parts: Array<{ key: string; label: string; weight: number; value: number }>;
  wellbeing: { breaksTaken: number; longestStretchMin: number; averageShiftMin: number };
  flags: Array<{ id: string; created_at: string; status: string; captured_at: string | null; active_app: string | null }>;
  disputes: EmployeeRequest[]; migrated: boolean; settings: { timezone: string };
};

const FLAG_PILL: Record<string, [string, string]> = {
  open: ['a', 'Open'], resolved: ['g', 'Resolved'], dismissed: ['n', 'Dismissed'], escalated: ['r', 'Escalated'],
};

export default function MyScorePage() {
  const { data, error, loading, reload, token } = usePortal<Score>('/api/me?view=score');
  const { modal, toast } = useUI();
  const td = useTimeDisplay();
  if (loading && !data) return <div className="empty">Loading your score…</div>;
  if (error || !data) return <div className="empty">{error || 'Couldn’t load your score'}</div>;
  const tz = data.settings.timezone;
  const disputed = (subject: string) => data.disputes.find((d) => d.subject === subject && d.status === 'pending');

  const dispute = (subject: string) => modal({
    title: `Dispute: ${subject}`,
    body: <div className="fld"><label htmlFor="dp-w">What’s wrong?</label><textarea id="dp-w" className="in" name="why" rows={3} placeholder="e.g. I was on a client call at that time" style={{ height: 'auto', padding: 10 }} /></div>,
    ok: 'Send to my manager',
    onOk: async (v) => {
      if (!String(v.why || '').trim()) { toast('Tell us what’s wrong', 'warn'); return false; }
      try {
        await apiFetch('/api/me/requests', { token: token || undefined, method: 'POST', expect: 'json', body: JSON.stringify({ kind: 'score_dispute', subject, reason: v.why }) });
        toast('Dispute sent. You’ll get a reply in Messages');
        void reload();
      } catch (e: any) { toast(e?.message || 'Couldn’t send the dispute', 'warn'); return false; }
    },
  });

  const score = data.score;
  return (
    <>
      <PageHead sub="How your score is worked out · last 7 shifts · only you and your managers see it" title="My score" />
      {!data.migrated && <MigrationNote file="migrations/20261204_employee_requests.sql" />}
      {score == null ? <div className="card empty">No tracked shifts in the last 7 days yet.</div> : (
        <section className="card pad row" style={{ gap: 20, flexWrap: 'nowrap' }}>
          <div className="ring">
            <svg width="120" height="120" viewBox="0 0 120 120" aria-hidden="true">
              <circle cx="60" cy="60" r="50" fill="none" style={{ stroke: 'var(--line)' }} strokeWidth="11" />
              <circle cx="60" cy="60" r="50" fill="none" stroke="#D4F65A" strokeWidth="11" strokeLinecap="round" strokeDasharray={`${Math.round((score / 100) * 314)} 314`} transform="rotate(-90 60 60)" />
            </svg>
            <span className="disp" style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', fontSize: 28, fontWeight: 600 }}>{score}</span>
          </div>
          <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 10 }}>
            {data.parts.map((p) => (
              <div key={p.key}>
                <div className="row" style={{ justifyContent: 'space-between', fontSize: 13.5 }}><span>{p.label} <span className="note">· {p.weight}% weight</span></span><span className="mono">{p.value}</span></div>
                <div className="bar" style={{ width: '100%', height: 7, marginTop: 5 }}><i style={{ width: `${p.value}%` }} /></div>
              </div>
            ))}
          </div>
        </section>
      )}
      <div className="card row" style={{ gap: 12, padding: '12px 16px', fontSize: 13.5 }}>
        Keystroke counts and mouse movement aren’t part of your score. Scheduled breaks never count as idle. Based on {data.daysWorked} shift{data.daysWorked === 1 ? '' : 's'}.
      </div>

      <section className="card">
        <div className="hd"><h2>Flags on your record</h2></div>
        <div className="list">
          {data.flags.length ? data.flags.map((f) => {
            // The dispute subject keeps its stored wording (workspace zone) so existing disputes still match.
            const stamp = new Date(f.captured_at || f.created_at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: tz });
            const subject = `Flag on ${stamp}`;
            const when = td.dateTime(f.captured_at || f.created_at);
            const [tone, label] = FLAG_PILL[f.status] || ['n', f.status];
            return (
              <div key={f.id} className="li">
                <span style={{ flex: 1 }}>Screenshot flagged for review{f.active_app ? ` (${f.active_app})` : ''} · <span className="note">{when}</span></span>
                <span className={`pill ${tone}`}>{label}</span>
                {data.migrated && (disputed(subject) ? <span className="pill a">Dispute sent</span> : <button type="button" className="btn sm" onClick={() => dispute(subject)}>Dispute</button>)}
              </div>
            );
          }) : <div className="empty">No flags. Nice.</div>}
        </div>
      </section>

      <div className="grid">
        <section className="card pad" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <h2>Your wellbeing</h2>
          <div className="sub">Private to you. Last 7 shifts.</div>
          {([
            ['Breaks taken', String(data.wellbeing.breaksTaken)],
            ['Longest stretch without a break', hm(data.wellbeing.longestStretchMin)],
            ['Average shift', hm(data.wellbeing.averageShiftMin)],
          ] as const).map(([l, v]) => <div key={l} className="row" style={{ justifyContent: 'space-between' }}><span className="sub">{l}</span><b className="mono">{v}</b></div>)}
        </section>
        <section className="card pad" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <h2>Disagree with your score?</h2>
          <div className="sub">Your manager reviews every dispute and replies in Messages.</div>
          {data.migrated && (disputed('My score')
            ? <span className="pill a" style={{ alignSelf: 'flex-start' }}>Dispute sent</span>
            : <button type="button" className="btn" style={{ alignSelf: 'flex-start' }} onClick={() => dispute('My score')}>Dispute my score</button>)}
          {data.disputes.filter((d) => d.status !== 'pending').slice(0, 3).map((d) => (
            <div key={d.id} className="note">{d.subject}: {d.status === 'approved' ? 'accepted' : d.status === 'denied' ? 'not accepted' : d.status}{d.decision_note ? ` · “${d.decision_note}”` : ''}</div>
          ))}
        </section>
      </div>
    </>
  );
}
