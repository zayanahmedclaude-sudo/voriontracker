'use client';

// My day (prototype pMe). The "Pulse coach" card is rule-based until the AI phase.

import Link from 'next/link';
import { useAuthStore } from '@/store/auth';
import { Icon, Kpis, PageHead, hm, initials } from '@/components/ui';
import { useTimeDisplay } from '@/lib/useTimeDisplay';
import { fmtTime, zoneShort } from '@/lib/format';
import { HC, hourLabels, captureText, longDate, shiftText, timeIn, usePortal, type PortalDay, type PortalSettings } from '@/components/portal';

type DayData = {
  today: string; target: number; settings: PortalSettings; day: PortalDay;
  averageActivityPct: number | null; lastScreenshotAt: string | null; unread: number;
  messages: Array<{ id: string; title: string; description: string; metadata: any; is_read: boolean; created_at: string }>;
};

const STATUS: Record<string, [string, string, string]> = {
  working: ['g', 'var(--green)', 'Tracking on'],
  idle: ['a', 'var(--amber)', 'Idle'],
  on_break: ['vv', 'var(--vio)', 'On break · tracking paused'],
  checked_out: ['n', 'var(--mute)', 'Shift ended'],
  offline: ['n', 'var(--mute)', 'Desktop app offline'],
};

function coachLine(d: PortalDay, avg: number | null) {
  if (!d.workedMin) return 'Your shift hasn’t started yet. Open the desktop app when you start work and tracking begins automatically.';
  const parts: string[] = [];
  if (d.longestStretchMin >= 120) parts.push(`You’ve worked ${hm(d.longestStretchMin)} without a break. A short one helps.`);
  else if (d.longestStretchMin >= 45) parts.push(`Your longest stretch tonight was ${hm(d.longestStretchMin)}.`);
  if (d.activityPct != null && avg != null) {
    if (d.activityPct >= avg + 5) parts.push(`Activity is ${d.activityPct}%, above your ${avg}% average.`);
    else if (d.activityPct <= avg - 5) parts.push(`Activity is ${d.activityPct}%, below your ${avg}% average.`);
  }
  if (d.idleMin >= 30) parts.push(`${hm(d.idleMin)} counted as idle so far.`);
  return parts.join(' ') || 'A steady shift so far. Keep it up.';
}

export default function MyDayPage() {
  const { user } = useAuthStore();
  const { data, error, loading } = usePortal<DayData>('/api/me?view=day');
  const td = useTimeDisplay();
  if (loading && !data) return <div className="empty">Loading your day…</div>;
  if (error || !data) return <div className="empty">{error || 'Couldn’t load your day'}</div>;
  const { day, settings: s, target } = data;
  const HOURS = hourLabels(day.date, td.prefs.clock24h);
  const first = (user?.name || '').split(' ')[0] || 'there';
  const pct = Math.min(100, Math.round((day.workedMin / target) * 100));
  const hour = Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone: s.timezone }).format(new Date()));
  const greetHour = Number(fmtTime(new Date(), td.zone, { clock24h: true }).split(':')[0]);
  const greet = greetHour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
  const [tone, dot, label] = STATUS[day.status] || STATUS.offline;
  const onBreak = day.status === 'on_break';
  const remaining = Math.max(0, target - day.workedMin);
  const finish = day.inProgress && remaining > 0 ? new Date(Date.now() + remaining * 60_000).toISOString() : null;
  const nowCell = (() => {
    if (data.today !== day.date) return -1;
    const [sh] = s.shiftStart.split(':').map(Number);
    return (hour - (Number.isFinite(sh) ? sh : 16) + 24) % 24;
  })();

  return (
    <>
      <PageHead
        sub={`${longDate(day.date, td.prefs)} · Shift ${shiftText(s.shiftStart, s.shiftEnd, td.prefs)} ${zoneShort(s.timezone)}`}
        title={`${greet}, ${first}`}
        right={<span className={`pill ${tone}`}><span className="dot" style={{ background: dot }} />{label}</span>}
      />
      {onBreak && (
        <div className="preview"><Icon name="eye" /><span style={{ flex: 1 }}>You’re on a break. Break time doesn’t count toward your hours. End it in the desktop app when you’re back.</span></div>
      )}

      <div className="grid">
        <section className="card pad row" style={{ gap: 20, flexWrap: 'nowrap' }}>
          <div className="ring">
            <svg width="120" height="120" viewBox="0 0 120 120" aria-hidden="true">
              <circle cx="60" cy="60" r="50" fill="none" style={{ stroke: 'var(--line)' }} strokeWidth="11" />
              <circle cx="60" cy="60" r="50" fill="none" stroke="#D4F65A" strokeWidth="11" strokeLinecap="round" strokeDasharray={`${Math.round((pct / 100) * 314)} 314`} transform="rotate(-90 60 60)" />
            </svg>
            <span style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', textAlign: 'center' }}>
              <span><span className="disp" style={{ fontSize: 22, fontWeight: 600, display: 'block' }}>{hm(day.workedMin)}</span><span className="note">of {hm(target).replace(' 00m', '')}</span></span>
            </span>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <h2>Today</h2>
            <span className="sub">
              {pct}% of your target.
              {finish ? ` At this pace you’ll finish around ${timeIn(finish, td.zone, td.prefs)}.` : day.workedMin >= target ? ' Target reached.' : ''}
            </span>
            {day.startedAt && <span className="note">Started {timeIn(day.startedAt, td.zone, td.prefs)}</span>}
          </div>
        </section>
        <section className="card">
          <Kpis items={[
            {
              label: 'Activity', value: day.activityPct == null ? '—' : `${day.activityPct}%`,
              delta: day.activityPct == null || data.averageActivityPct == null ? undefined
                : day.activityPct >= data.averageActivityPct ? 'at or above your average' : 'below your average',
              deltaColor: day.activityPct != null && data.averageActivityPct != null && day.activityPct >= data.averageActivityPct ? 'var(--green)' : 'var(--ink2)',
            },
            { label: 'Idle', value: hm(day.idleMin), deltaColor: 'var(--ink2)' },
            { label: 'Breaks', value: String(day.breaks), delta: `${hm(day.breakMin)} used`, deltaColor: 'var(--ink2)' },
          ]} />
        </section>
      </div>

      <section className="card pad" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="row" style={{ justifyContent: 'space-between' }}><h2>Your shift so far</h2><span className="note">hours in {zoneShort(s.timezone)} · only you and your admins see this</span></div>
        <div className="heat">
          {day.heat.map((c, k) => {
            const future = nowCell >= 0 && k > nowCell;
            return <i key={k} title={`${HOURS[k]}: ${future ? 'later' : c}`} style={{ height: 30, background: future ? 'transparent' : HC[c] || 'transparent', ...(future ? { border: '1px dashed var(--line2)' } : {}) }} />;
          })}
        </div>
        <div style={{ display: 'flex', gap: 3 }}>{HOURS.map((l) => <span key={l} className="mono note" style={{ flex: 1, textAlign: 'center', fontSize: 10.5 }}>{l}</span>)}</div>
      </section>

      <div className="grid">
        <section className="aicard span2" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <div className="ailab">Your shift notes</div>
            <span className="pill n"><Icon name="lock" size={11} />Private to you</span>
          </div>
          <p className="disp" style={{ margin: 0, fontSize: 18, lineHeight: 1.45, fontWeight: 500 }}>{coachLine(day, data.averageActivityPct)}</p>
          <div className="row"><Link className="btn sm" href="/me/time">Open my timesheet</Link><Link className="btn sm" href="/me/score">How my score works</Link></div>
        </section>
        <section className="card">
          <div className="hd"><h2>Messages{data.unread ? <span className="pill l" style={{ marginLeft: 8 }}>{data.unread} new</span> : null}</h2><Link className="btn sm gh" href="/me/inbox">All <Icon name="arrow" size={13} /></Link></div>
          <div className="list">
            {data.messages.length ? data.messages.map((m) => {
              const from = m.metadata?.from_name || 'HourKeepr';
              return (
                <div className="li" key={m.id} style={{ alignItems: 'flex-start' }}>
                  <span className="av" style={{ width: 28, height: 28, fontSize: 10 }}>{initials(from)}</span>
                  <div style={{ flex: 1 }}>
                    <b style={{ fontWeight: 500 }}>{from}</b> <span className="note">{td.dateTime(m.created_at)}</span>
                    <div className="sub" style={{ color: 'var(--ink2)' }}>{m.description || m.title}</div>
                  </div>
                </div>
              );
            }) : <div className="empty">No messages.</div>}
          </div>
        </section>
      </div>

      <div className="card row" style={{ gap: 12, padding: '12px 16px' }}>
        <Icon name="shield" size={16} color="#5BE49B" />
        <span style={{ flex: 1, minWidth: 220, fontSize: 13 }}>
          Tracking covers apps and websites, idle time, and {captureText(s.screenshotIntervalSec).toLowerCase()}
          {data.lastScreenshotAt ? ` (last at ${timeIn(data.lastScreenshotAt, td.zone, td.prefs)})` : ''}. We never record keystrokes, your camera or microphone.
        </span>
        {s.privacyPageEnabled && <Link className="btn sm" href="/me/privacy">What’s tracked</Link>}
      </div>
    </>
  );
}
