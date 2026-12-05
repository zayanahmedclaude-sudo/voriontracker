'use client';

// Privacy & data (prototype pMePrivacy). Can be switched off in Settings → Tracking.

import { apiFetch } from '@/lib/api-client';
import { Icon, PageHead, Pill, useUI } from '@/components/ui';
import { useTimeDisplay } from '@/lib/useTimeDisplay';
import { zoneShort } from '@/lib/format';
import { captureText, downloadMyData, shiftText, usePortal, type PortalSettings } from '@/components/portal';

type Privacy = {
  settings: PortalSettings; viewers: string[]; retentionDays: number; blurForMe: boolean; role: string;
  devices: Array<{ hostname: string | null; os_platform: string | null; app_version: string | null; last_seen_at: string | null }>;
};
type DataKind = 'data_export' | 'data_erasure';
type MyRequests = {
  migrated: boolean; dataRequests?: boolean;
  retention?: { screenshotsDays: number; activityDays: number | null; recordingsDays: number | null } | null;
  rows: Array<{ id: string; kind: string; status: string; created_at: string; decided_at: string | null; decision_note: string | null }>;
};
const DATA_LABEL: Record<DataKind, string> = { data_export: 'Copy of my data', data_erasure: 'Delete my monitoring data' };
const DATA_STATUS: Record<string, ['a' | 'g' | 'r' | 'n', string]> = { pending: ['a', 'Waiting for an answer'], approved: ['g', 'Done'], denied: ['r', 'Not approved'], cancelled: ['n', 'Withdrawn'] };

export default function PrivacyPage() {
  const { data, error, loading, token } = usePortal<Privacy>('/api/me?view=privacy');
  const mine = usePortal<MyRequests>('/api/me/requests');
  const { toast, modal } = useUI();
  const td = useTimeDisplay();
  if (loading && !data) return <div className="empty">Loading…</div>;
  if (error || !data) return <div className="empty">{error || 'Couldn’t load this page'}</div>;
  const s = data.settings;
  if (!s.privacyPageEnabled) {
    return (
      <>
        <PageHead title="Privacy &amp; data" />
        <div className="card empty">Your company hasn’t turned on this page. Ask your admin what’s tracked.</div>
      </>
    );
  }
  const tracked = [
    'Which apps and websites you use, and for how long',
    'Active versus idle time (keyboard and mouse activity, not what you type)',
    `${captureText(s.screenshotIntervalSec)} while you’re working`,
    'Device events such as USB drives being connected',
  ];
  const never = ['The content of what you type', 'Your camera or microphone', 'Personal devices without the desktop app'];
  const dev = data.devices[0];
  const ago = (iso: string | null) => {
    if (!iso) return 'not yet';
    const min = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
    return min < 2 ? 'just now' : min < 60 ? `${min} min ago` : min < 1440 ? `${Math.round(min / 60)} h ago` : `${Math.round(min / 1440)} days ago`;
  };
  const ret = mine.data?.dataRequests ? mine.data.retention : null;
  const rows: Array<[string, string]> = [
    ['Who can see your screenshots', `${data.viewers.length ? data.viewers.join(', ') : 'Your admins'}, and you`],
    ['Live view', 'Admins can watch your screen live. You’ll see a notice on your computer while it happens.'],
    ['How long data is kept', ret
      ? `Screenshots ${ret.screenshotsDays} days · app and idle activity ${ret.activityDays ? `${ret.activityDays} days` : 'kept until deleted'} · recordings ${ret.recordingsDays ? `${ret.recordingsDays} days` : 'kept until deleted'} · attendance and timesheets are kept as payroll records`
      : `Screenshots ${data.retentionDays} days · time and activity 1 year`],
    ['Sensitive data', data.blurForMe ? 'Screenshots are shown blurred by default to the people who review them' : 'Screenshots are shown as captured to the people who can review them'],
    ['Idle time', `Counted after ${Math.round(s.idleAfterSec / 60) || 1} minute${s.idleAfterSec >= 120 ? 's' : ''} without keyboard or mouse activity`],
    ['Your shift', `${shiftText(s.shiftStart, s.shiftEnd, td.prefs)} ${zoneShort(s.timezone)} (${s.timezone})`],
    ['Your device', dev ? `${dev.hostname || 'This computer'} · agent v${dev.app_version || '?'} · last check-in ${ago(dev.last_seen_at)}` : 'No computer registered yet'],
  ];
  const download = async () => {
    try { await downloadMyData(token); } catch (e: any) { toast(e?.message || 'Couldn’t prepare your data', 'warn'); }
  };
  // Data requests (export / erasure) go to Privacy & compliance; the latest of each kind is shown.
  const canAsk = !!mine.data?.dataRequests;
  const latest = (k: DataKind) => mine.data?.rows.find((r) => r.kind === k) || null;
  const ask = (kind: DataKind) => modal({
    title: kind === 'data_export' ? 'Request a copy of your data?' : 'Ask to delete your monitoring data?',
    body: (
      <>
        <p className="sub" style={{ margin: 0 }}>
          {kind === 'data_export'
            ? 'Your admin prepares a copy of everything HourKeepr keeps about you and sends it to you. You can still use “Download my data” any time.'
            : 'If approved, your screenshots, activity timeline, input statistics, AI-tool time, integrity flags and recording records are deleted for good. Your profile, attendance, timesheets and requests are kept as payroll and legal records. Data under a legal hold can’t be deleted until the hold ends.'}
        </p>
        <div className="fld"><label htmlFor="dr-r">Anything to add? (optional)</label>
          <textarea id="dr-r" className="in" name="reason" rows={3} style={{ height: 'auto', padding: 10 }} /></div>
      </>
    ),
    ok: kind === 'data_export' ? 'Send request' : 'Ask to delete',
    danger: kind === 'data_erasure',
    onOk: async (v) => {
      try {
        const r = await apiFetch<{ alreadyPending?: boolean }>('/api/me/requests', {
          token: token || undefined, method: 'POST', expect: 'json', body: JSON.stringify({ kind, reason: String(v.reason || '') }),
        });
        toast(r?.alreadyPending ? 'You already asked. Your request is still waiting.' : 'Request sent to your admins');
        await mine.reload();
      } catch (e: any) { toast(e?.message || 'Couldn’t send the request', 'warn'); return false; }
    },
  });
  const withdraw = async (id: string) => {
    try {
      await apiFetch('/api/me/requests', { token: token || undefined, method: 'PATCH', expect: 'json', body: JSON.stringify({ id, cancel: true }) });
      toast('Request withdrawn');
      await mine.reload();
    } catch (e: any) { toast(e?.message || 'Couldn’t withdraw the request', 'warn'); }
  };
  return (
    <>
      <PageHead sub="Plain-language summary of your workspace’s settings" title="Privacy &amp; data"
        right={<button type="button" className="btn" onClick={download}><Icon name="download" size={14} />Download my data</button>} />
      <div className="grid">
        <section className="card pad" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <h2 style={{ color: 'var(--green)' }}>What’s tracked</h2>
          {tracked.map((t) => <div key={t} className="row" style={{ flexWrap: 'nowrap', alignItems: 'flex-start', gap: 10, fontSize: 13.5 }}><Icon name="check" size={16} color="#5BE49B" /><span>{t}</span></div>)}
        </section>
        <section className="card pad" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <h2 style={{ color: 'var(--danger)' }}>What’s never tracked</h2>
          {never.map((t) => <div key={t} className="row" style={{ flexWrap: 'nowrap', alignItems: 'flex-start', gap: 10, fontSize: 13.5 }}><Icon name="x" size={16} color="var(--danger)" /><span>{t}</span></div>)}
        </section>
      </div>
      <section className="card">
        <div className="list">
          {rows.map(([l, v]) => (
            <div key={l} className="li" style={{ alignItems: 'flex-start' }}>
              <b style={{ fontWeight: 500, width: 220, flex: 'none' }}>{l}</b>
              <span className="sub" style={{ flex: 1, color: 'var(--ink2)' }}>{v}</span>
            </div>
          ))}
        </div>
      </section>
      {canAsk && (
        <section className="card">
          <div className="hd"><h2>Your data rights</h2></div>
          <div className="list">
            {(['data_export', 'data_erasure'] as DataKind[]).map((k) => {
              const r = latest(k);
              const pending = r?.status === 'pending';
              const [tone, text]: ['a' | 'g' | 'r' | 'n', string] = r ? DATA_STATUS[r.status] || ['n', r.status] : ['n', ''];
              return (
                <div key={k} className="li" style={{ flexWrap: 'wrap' }}>
                  <span style={{ flex: 1, minWidth: 200 }}>
                    <b style={{ fontWeight: 500 }}>{DATA_LABEL[k]}</b>
                    {r && <span className="note" style={{ display: 'block' }}>Asked {td.date(r.created_at, td.zone, { short: true })}{r.decision_note && r.status !== 'pending' ? ` · ${r.decision_note}` : ''}</span>}
                  </span>
                  {r && <Pill tone={tone}>{text}</Pill>}
                  {pending
                    ? <button type="button" className="btn sm gh" onClick={() => withdraw(r!.id)}>Withdraw</button>
                    : <button type="button" className={`btn sm${k === 'data_erasure' ? ' d' : ''}`} onClick={() => ask(k)}>
                        {k === 'data_export' ? 'Request a copy of my data' : 'Ask to delete my monitoring data'}
                      </button>}
                </div>
              );
            })}
          </div>
        </section>
      )}
    </>
  );
}
