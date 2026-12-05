'use client';

// Privacy & compliance (prototype pCompliance): summary, monitoring-notice
// versions and acknowledgments, retention per data type with legal holds,
// employee data requests (export / erasure) and the access audit.
// Not built yet from the prototype: Region profiles, AI governance,
// Sensitive screens and Wellbeing.

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore } from '@/store/auth';
import { useAccess } from '@/lib/useAccess';
import { useTimeDisplay } from '@/lib/useTimeDisplay';
import { csvTimestamp } from '@/lib/format';
import { Chips, Icon, Kpis, PageHead, Pill, Who, downloadText, toCsv, useUI } from '@/components/ui';
import { MigrationNote } from '@/components/portal';

type Retention = { screenshotsDays: number; activityDays: number | null; recordingsDays: number | null };
type Consent = { version: number; label: string; at: string; source: string } | null;
type Notice = { version: number; label: string; body: string; publishedAt: string | null; publishedBy: string | null };
type Hold = { id: string; employee_id: string; name: string; reason: string; placed_at: string; released_at: string | null; placed_by: string | null; released_by: string | null };
type Counts = { screenshots: number; screenshotFiles: number; timelineEvents: number; inputWindows: number; aiToolUsage: number; integrityFlags: number; recordings: number };
type DataRequest = {
  id: string; employeeId: string; name: string; email: string; kind: 'data_export' | 'data_erasure'; reason: string; status: string;
  createdAt: string; decidedAt: string | null; decisionNote: string | null; decidedBy: string | null; ageDays: number;
  erasure: { done: boolean; counts: Partial<Counts> } | null;
};
type Data = {
  migrated: boolean; today: string; can: { u: boolean };
  retention: Retention; retentionUpdatedAt: string | null;
  notice: Notice; notices: Notice[];
  people: Array<{ id: string; name: string; department: string | null; consent: Consent; lastConsent: Consent }>;
  everyone: Array<{ id: string; name: string; status: string }>;
  holds: Hold[]; requests: DataRequest[];
  lastCleanup: { run_key: string; ran_at: string; details: any } | null;
  lastScreenshotRun: string | null;
  summary: { active: number; consented: number; openRequests: number; overdueRequests: number; held: number; gaps: Array<{ tone: 'r' | 'a' | 'g'; text: string }> };
};
type Preview = {
  retention: Retention; heldPeople: number;
  screenshots: { cutoff: string; eligible: number } | { error: string };
  activity: null | { cutoff: string; timelineEvents: number; inputWindows: number | null; aiToolUsage: number | null };
  recordings: null | { cutoff: string; recordings: number };
};
type Plan = { held: boolean; plan: { screenshots: number; flaggedScreenshotsKept: number; timelineEvents: number; inputWindows: number | null; aiToolUsage: number | null; integrityFlags: number | null; recordings: number } };
type AuditItem = { id: string; actorName: string | null; actorEmail: string | null; exportType: string; target: string | null; startDate: string | null; endDate: string | null; createdAt: string };

const TABS = ['Summary', 'Notices', 'Retention', 'Data requests', 'Access audit'] as const;
type Tab = typeof TABS[number];
const SHOT_DAYS = [7, 14, 30, 60, 90];
const ACTIVITY_DAYS = [30, 60, 90, 180, 365];
const RECORDING_DAYS = [7, 14, 30, 90];
const KIND_LABEL = { data_export: 'Copy of data', data_erasure: 'Delete monitoring data' } as const;
const STATUS: Record<string, ['a' | 'g' | 'r' | 'n', string]> = { pending: ['a', 'Pending'], approved: ['g', 'Approved'], denied: ['r', 'Denied'], cancelled: ['n', 'Withdrawn'] };
const num = (n: number | null | undefined) => (n == null ? '—' : Number(n).toLocaleString());
const keep = (d: number | null) => (d == null ? 'Kept until deleted' : `${d} days`);
const exportLabel = (t: string) => t.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

/** Same layout as the employee's "Download my data" CSV. */
function personCsv(d: any) {
  const p = d.profile || {};
  return toCsv([
    ['Section', 'When', 'Detail', 'Value', 'Time zone'],
    ['Profile', '', 'Name', p.full_name], ['Profile', '', 'Email', p.email], ['Profile', '', 'Role', p.role],
    ['Profile', '', 'Employee code', p.employee_code || ''], ['Profile', '', 'Team', p.department || ''],
    ...(d.devices || []).map((x: any) => ['Device', csvTimestamp(x.last_seen_at), `${x.hostname || ''} · ${x.os_platform || ''} ${x.os_version || ''}`.trim(), `agent ${x.app_version || ''}`]),
    ...(d.attendance || []).map((x: any) => ['Shift', csvTimestamp(x.check_in), `ended ${csvTimestamp(x.check_out) || 'not yet'}`, `${x.total_minutes ?? ''} min`]),
    ...(d.screenshots || []).map((x: any) => ['Screenshot', csvTimestamp(x.captured_at), x.active_app || '', x.activity_pct == null ? '' : `${x.activity_pct}% active`]),
    ...(d.requests || []).map((x: any) => ['Request', csvTimestamp(x.created_at), `${x.kind}${x.work_date ? ' ' + x.work_date : ''}${x.subject ? ' ' + x.subject : ''}`, x.status]),
  ].map((r, i) => (i === 0 || r.length > 4 ? r : [...r, r[1] ? 'UTC' : ''])));
}

function cleanupText(details: any) {
  if (!details || typeof details !== 'object') return 'No details';
  if (details.skipped) return 'Skipped: migration not applied';
  if (details.error) return `Failed: ${details.error}`;
  const parts: string[] = [];
  if (details.activity && typeof details.activity === 'object') parts.push(`${num(details.activity.timelineEvents)} timeline events, ${num(details.activity.inputWindows)} input windows, ${num(details.activity.aiToolUsage)} AI-tool days`);
  if (details.recordings && typeof details.recordings === 'object') parts.push(`${num(details.recordings.recordings)} recordings`);
  return parts.length ? `Deleted ${parts.join(', ')}` : 'Nothing to delete (activity and recordings kept)';
}

export default function CompliancePage() {
  const { token } = useAuthStore();
  const { can } = useAccess();
  const { modal, toast } = useUI();
  const td = useTimeDisplay();
  const [tab, setTab] = useState<Tab>('Summary');
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState('');
  const [ret, setRet] = useState<Retention | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [audit, setAudit] = useState<AuditItem[] | null>(null);
  const [auditError, setAuditError] = useState('');
  const canAudit = can('audit', 'r');

  const load = useCallback(async () => {
    if (!token) return;
    try {
      const d = await apiFetch<Data>('/api/compliance', { token, expect: 'json' });
      setData(d);
      setRet(d.retention);
      setError('');
    } catch (e: any) { setError(e?.message || 'Couldn’t load Privacy & compliance'); }
  }, [token]);
  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    if (tab !== 'Access audit' || !canAudit || !token || audit) return;
    apiFetch<AuditItem[]>('/api/export-access-logs?limit=25', { token, expect: 'json' })
      .then((d) => setAudit(Array.isArray(d) ? d : []))
      .catch((e: any) => setAuditError(e?.status === 403 ? 'Only Super Admins can read the audit log.' : e?.message || 'Couldn’t load the audit log'));
  }, [tab, canAudit, token, audit]);

  const send = async (path: string, method: 'POST' | 'PUT' | 'PATCH', body: object, done: string | ((r: any) => string)) => {
    try {
      const r = await apiFetch<any>(path, { token: token || undefined, method, expect: 'json', body: JSON.stringify(body) });
      toast(typeof done === 'function' ? done(r) : done);
      await load();
      return r ?? true;
    } catch (e: any) { toast(e?.message || 'Couldn’t save', 'warn'); return false; }
  };

  if (!data) return error ? <div className="card empty">{error}</div> : <div className="empty">Loading Privacy &amp; compliance…</div>;
  const u = data.can.u && data.migrated;
  const s = data.summary;
  const pendingAck = data.people.filter((p) => !p.consent);
  const activeHolds = data.holds.filter((h) => !h.released_at);
  const heldIds = new Set(activeHolds.map((h) => h.employee_id));
  const openRequests = data.requests.filter((r) => r.status === 'pending');

  // ---------------------------------------------------------------- actions

  const publishNotice = () => modal({
    title: `Publish notice version ${data.notice.version + 1}?`,
    body: (
      <>
        <p className="sub" style={{ margin: 0 }}>Everyone must acknowledge the new version in the desktop app. Their acknowledgment of earlier versions stays on record.</p>
        <div className="fld"><label htmlFor="nv-b">Notice text</label>
          <textarea id="nv-b" className="in" name="body" rows={9} defaultValue={data.notice.body} /></div>
      </>
    ),
    ok: 'Publish',
    onOk: async (v) => ((await send('/api/compliance/notices', 'POST', { body: v.body }, (r) => `Notice version ${r?.version} published. Everyone will be asked to acknowledge it.`)) ? undefined : false),
  });

  const remind = () => modal({
    title: 'Remind people who haven’t acknowledged?',
    body: <p className="sub" style={{ margin: 0 }}>{pendingAck.length} {pendingAck.length === 1 ? 'person gets' : 'people get'} a message in HourKeepr asking them to read and acknowledge notice version {data.notice.version} in the desktop app.</p>,
    ok: 'Send reminders',
    onOk: async () => ((await send('/api/compliance/remind', 'POST', {}, (r) => `Reminder sent to ${r?.sent ?? 0} ${r?.sent === 1 ? 'person' : 'people'}`)) ? undefined : false),
  });

  const saveRetention = () => ret && send('/api/compliance/retention', 'PUT', ret, 'Retention saved. It applies from tonight’s clean-up.');

  const runPreview = async () => {
    setBusy('preview');
    try { setPreview(await apiFetch<Preview>('/api/compliance/preview', { token: token || undefined, expect: 'json' })); }
    catch (e: any) { toast(e?.message || 'Couldn’t count what a clean-up would delete', 'warn'); }
    finally { setBusy(null); }
  };

  const addHold = () => modal({
    title: 'Add a legal hold',
    body: (
      <>
        <div className="fld"><label htmlFor="lh-p">Person</label>
          <select id="lh-p" className="in" name="who" defaultValue="">
            <option value="" disabled>Choose a person</option>
            {data.everyone.filter((p) => !heldIds.has(p.id)).map((p) => <option key={p.id} value={p.id}>{p.name}{p.status !== 'active' ? ` (${p.status})` : ''}</option>)}
          </select></div>
        <div className="fld"><label htmlFor="lh-w">Reason</label><input id="lh-w" className="in" name="why" maxLength={500} placeholder="e.g. Open HR investigation" /></div>
        <span className="note">While the hold is on, retention skips this person and their data can’t be erased.</span>
      </>
    ),
    ok: 'Place hold',
    onOk: async (v) => {
      if (!v.who) { toast('Choose a person', 'warn'); return false; }
      if (!String(v.why || '').trim()) { toast('Add the reason for the hold', 'warn'); return false; }
      return (await send('/api/compliance/holds', 'POST', { employeeId: v.who, reason: v.why }, (r) => `Legal hold placed on ${r?.name || 'the person'}`)) ? undefined : false;
    },
  });

  const releaseHold = (h: Hold) => modal({
    title: `Release the hold on ${h.name}?`,
    body: <p className="sub" style={{ margin: 0 }}>Retention applies to their data again from the next clean-up. The hold stays on record as released.</p>,
    ok: 'Release',
    onOk: async () => ((await send('/api/compliance/holds', 'PATCH', { id: h.id }, `Legal hold released: ${h.name}`)) ? undefined : false),
  });

  const prepareExport = async (r: DataRequest) => {
    setBusy(r.id);
    try {
      const out = await apiFetch<any>('/api/compliance/requests', { token: token || undefined, method: 'POST', expect: 'json', body: JSON.stringify({ id: r.id, action: 'export' }) });
      downloadText(`hourkeepr-data-${String(r.name || 'person').toLowerCase().replace(/[^a-z0-9]+/g, '-')}.csv`, personCsv(out.data));
      toast(`Export for ${r.name} downloaded${r.status === 'pending' ? ' and the request marked approved' : ''}`);
      await load();
    } catch (e: any) { toast(e?.message || 'Couldn’t prepare the export', 'warn'); }
    finally { setBusy(null); }
  };

  const runErasure = async (r: DataRequest, action: 'approve' | 'continue') => {
    setBusy(r.id);
    try {
      let res = await apiFetch<any>('/api/compliance/requests', { token: token || undefined, method: 'POST', expect: 'json', body: JSON.stringify({ id: r.id, action }) });
      for (let i = 0; i < 60 && !res.done; i++) {
        toast(`Still erasing ${r.name}’s data · ${num(res.counts?.screenshots)} screenshots so far`);
        res = await apiFetch<any>('/api/compliance/requests', { token: token || undefined, method: 'POST', expect: 'json', body: JSON.stringify({ id: r.id, action: 'continue' }) });
      }
      toast(res.done ? `${r.name}’s monitoring data was erased` : 'Erasure paused. Use “Continue erasure” to finish.');
    } catch (e: any) { toast(e?.message || 'The erasure stopped', 'warn'); }
    finally { setBusy(null); await load(); }
  };

  const approveErasure = async (r: DataRequest) => {
    let p: Plan;
    try { p = await apiFetch<Plan>(`/api/compliance/requests?id=${encodeURIComponent(r.id)}`, { token: token || undefined, expect: 'json' }); }
    catch (e: any) { toast(e?.message || 'Couldn’t count the person’s data', 'warn'); return; }
    if (p.held) { toast(`${r.name} is on legal hold. Release the hold before erasing their data.`, 'warn'); return; }
    const x = p.plan;
    const lines: Array<[string, number | null]> = [
      ['Screenshots, with their stored images', x.screenshots], ['Activity timeline events (apps, idle, location)', x.timelineEvents],
      ['Input-statistics windows', x.inputWindows], ['AI-tool day totals', x.aiToolUsage], ['Integrity flags', x.integrityFlags],
      ['Screen recording records', x.recordings],
    ];
    modal({
      title: `Erase ${r.name}’s monitoring data?`,
      body: (
        <>
          <p className="sub" style={{ margin: 0 }}>This deletes, for good:</p>
          <div className="list">
            {lines.map(([l, n]) => <div key={l} className="li"><span style={{ flex: 1 }}>{l}</span><b className="mono">{n == null ? 'none (not set up yet)' : num(n)}</b></div>)}
          </div>
          <span className="note">
            Kept: their profile, attendance, timesheets and requests (payroll and legal records){x.flaggedScreenshotsKept ? `, and ${num(x.flaggedScreenshotsKept)} screenshot${x.flaggedScreenshotsKept === 1 ? '' : 's'} under a flag review (evidence)` : ''}.
            Their recording video files are deleted from storage too. Past reports may show less activity detail.
          </span>
        </>
      ),
      ok: 'Erase data', danger: true,
      onOk: () => { void runErasure(r, 'approve'); },
    });
  };

  const deny = (r: DataRequest) => modal({
    title: `Deny ${r.name}’s request?`,
    body: (
      <div className="fld"><label htmlFor="dn-n">Reason (sent to {r.name.split(' ')[0]})</label>
        <textarea id="dn-n" className="in" name="note" rows={3} maxLength={500} /></div>
    ),
    ok: 'Deny', danger: true,
    onOk: async (v) => {
      if (!String(v.note || '').trim()) { toast('Say why the request is denied', 'warn'); return false; }
      return (await send('/api/compliance/requests', 'POST', { id: r.id, action: 'deny', note: v.note }, 'Request denied')) ? undefined : false;
    },
  });

  const auditCsv = () => audit && downloadText('access-audit.csv', toCsv([
    ['User', 'Email', 'Export', 'Covers', 'When (UTC)', 'When (local)', 'Time zone'],
    ...audit.map((a) => [a.actorName || '', a.actorEmail || '', exportLabel(a.exportType), [a.startDate, a.endDate].filter(Boolean).join(' – ') || a.target || '',
      csvTimestamp(a.createdAt), td.dateTime(a.createdAt), td.zone]),
  ]));

  // ---------------------------------------------------------------- tabs

  const retentionRows: Array<[string, string, string]> = [
    ['Screenshots', `${data.retention.screenshotsDays} days`, 'The stored image is removed; the time and activity it counted stay in reports. Screenshots under a flag review are kept.'],
    ['Activity', keep(data.retention.activityDays), 'App and idle timeline events, input statistics and AI-tool time.'],
    ['Recordings', keep(data.retention.recordingsDays), 'Screen recording records.'],
  ];
  const lastClean = data.lastCleanup;

  const summaryTab = (
    <>
      <Kpis items={[
        { label: 'Consent on current notice', value: `${s.consented}/${s.active}`, delta: data.migrated ? `version ${data.notice.label}` : 'after the migration' },
        { label: 'Open data requests', value: s.openRequests, delta: s.overdueRequests ? `${s.overdueRequests} overdue` : 'none overdue', deltaColor: s.overdueRequests ? 'var(--red)' : undefined },
        { label: 'People on legal hold', value: s.held },
        // Two jobs clean up: the nightly retention run (activity, recordings) and the
        // screenshot clean-up. Show whichever ran last, so the card never says
        // "Never" while the screenshot one is running.
        (() => {
          const shotAt = data.lastScreenshotRun ? new Date(data.lastScreenshotRun).getTime() : 0;
          const runAt = lastClean ? new Date(lastClean.ran_at).getTime() : 0;
          if (!shotAt && !runAt) return { label: 'Last clean-up', value: 'Never', delta: 'Runs nightly once set up' };
          return runAt >= shotAt
            ? { label: 'Last clean-up', value: td.date(lastClean!.ran_at, td.zone, { short: true }), delta: cleanupText(lastClean!.details) }
            : { label: 'Last clean-up', value: td.date(data.lastScreenshotRun!, td.zone, { short: true }), delta: 'Old screenshots removed' };
        })(),
      ]} />
      <div className="grid">
        <section className="card">
          <div className="hd"><h2>Retention</h2>{data.can.u && <button type="button" className="btn sm" onClick={() => setTab('Retention')}>Change</button>}</div>
          <div className="list">
            {retentionRows.map(([l, v, d]) => (
              <div key={l} className="li" style={{ alignItems: 'flex-start' }}>
                <span style={{ flex: 1 }}><b style={{ fontWeight: 500 }}>{l}</b><span className="note" style={{ display: 'block' }}>{d}</span></span>
                <span className="mono">{v}</span>
              </div>
            ))}
            <div className="li"><span className="note" style={{ flex: 1 }}>Screenshot clean-up last ran</span><span className="mono note">{data.lastScreenshotRun ? td.dateTime(data.lastScreenshotRun) : 'never'}</span></div>
          </div>
        </section>
        <section className="card">
          <div className="hd"><h2>Checklist</h2></div>
          <div className="list">
            {(data.migrated ? s.gaps : [{ tone: 'a' as const, text: 'Apply the migration to record consent per notice version, legal holds and data requests.' }]).map((g) => (
              <div key={g.text} className="li" style={{ alignItems: 'flex-start' }}>
                <Pill tone={g.tone}>{g.tone === 'g' ? 'OK' : g.tone === 'r' ? 'Overdue' : 'To do'}</Pill>
                <span style={{ flex: 1, fontSize: 13.5 }}>{g.text}</span>
              </div>
            ))}
          </div>
        </section>
      </div>
    </>
  );

  const noticesTab = (
    <>
      <section className="card pad" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <h2>Monitoring notice · version {data.notice.version}{data.notice.label !== `v${data.notice.version}` ? ` (${data.notice.label})` : ''}</h2>
          <span className="note">{data.notice.publishedAt ? `Published ${td.date(data.notice.publishedAt, td.zone, { short: true })}${data.notice.publishedBy ? ` by ${data.notice.publishedBy}` : ''}` : 'Built-in notice'}</span>
        </div>
        <div className="sub" style={{ background: 'var(--bg)', border: '1px solid var(--line)', borderRadius: 10, padding: '12px 14px', lineHeight: 1.6, whiteSpace: 'pre-wrap' }}>{data.notice.body}</div>
        {u && (
          <div className="row">
            <button type="button" className="btn" onClick={publishNotice}>Publish new version</button>
            {pendingAck.length > 0 && <button type="button" className="btn" onClick={remind}><Icon name="send" size={13} />Remind people who haven’t acknowledged</button>}
          </div>
        )}
        <div className="note">Shown in the desktop app before tracking starts. People must acknowledge it again whenever you publish a new version.</div>
      </section>
      <section className="card">
        <div className="hd"><h2>Acknowledgments</h2><span className="note">{s.consented} of {s.active}</span></div>
        <div className="scroll">
          <table>
            <thead><tr><th>Person</th><th>Status</th><th>Date</th><th>Version</th></tr></thead>
            <tbody>
              {data.people.map((p) => (
                <tr key={p.id}>
                  <td><Who name={p.name} detail={p.department || undefined} /></td>
                  <td>{p.consent ? <Pill tone="g">Acknowledged</Pill> : <Pill tone="a">Pending</Pill>}</td>
                  <td className="mono note">{p.consent ? td.date(p.consent.at, td.zone, { short: true }) : p.lastConsent ? `last ${td.date(p.lastConsent.at, td.zone, { short: true })}` : '—'}</td>
                  <td className="mono note">{p.consent?.label || (p.lastConsent ? `${p.lastConsent.label} (older)` : '—')}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {!data.people.length && <div className="empty">{data.migrated ? 'No tracked people yet.' : 'Acknowledgments per version are recorded after the migration.'}</div>}
        </div>
      </section>
      <section className="card">
        <div className="hd"><h2>Version history</h2></div>
        <div className="list">
          {data.notices.map((n) => (
            <div key={n.version} className="li">
              <b className="mono" style={{ width: 90 }} title={n.label !== `v${n.version}` ? `Desktop app version ${n.label}` : undefined}>v{n.version}</b>
              <span className="sub" style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{n.body}</span>
              <span className="note">{n.publishedAt ? td.date(n.publishedAt, td.zone, { short: true }) : ''}{n.publishedBy ? ` · ${n.publishedBy}` : ''}</span>
              <button type="button" className="btn sm gh" onClick={() => modal({ title: `Notice version ${n.version}`, body: <div className="sub" style={{ whiteSpace: 'pre-wrap', lineHeight: 1.6 }}>{n.body}</div>, ok: 'Close' })}>View</button>
            </div>
          ))}
          {!data.notices.length && <div className="empty">Version history starts with the migration (the built-in notice becomes version 1).</div>}
        </div>
      </section>
    </>
  );

  const sel = (id: string, label: string, value: number | null, options: number[], allowKeep: boolean, onChange: (v: number | null) => void, hint: string) => (
    <div className="row" style={{ flexWrap: 'nowrap', padding: '12px 0', borderTop: id === 'rt-s' ? undefined : '1px solid var(--line-soft)' }}>
      <span style={{ flex: 1 }}><label htmlFor={id} style={{ fontWeight: 500 }}>{label}</label><span className="note" style={{ display: 'block' }}>{hint}</span></span>
      <select id={id} className="in" style={{ height: 34 }} disabled={!u} value={value == null ? 'keep' : String(value)}
        onChange={(e) => onChange(e.target.value === 'keep' ? null : Number(e.target.value))}>
        {options.map((n) => <option key={n} value={n}>{n} days</option>)}
        {allowKeep && <option value="keep">Keep everything</option>}
      </select>
    </div>
  );
  const changed = ret && (ret.screenshotsDays !== data.retention.screenshotsDays || ret.activityDays !== data.retention.activityDays || ret.recordingsDays !== data.retention.recordingsDays);

  const retentionTab = ret && (
    <>
      <section className="card pad">
        {sel('rt-s', 'Screenshots', ret.screenshotsDays, SHOT_DAYS, false, (v) => setRet({ ...ret, screenshotsDays: v ?? 14 }), 'The stored image is removed; reports keep the time it counted. Flagged screenshots are kept.')}
        {sel('rt-a', 'Activity', ret.activityDays, ACTIVITY_DAYS, true, (v) => setRet({ ...ret, activityDays: v }), 'App and idle timeline events, input statistics, AI-tool time')}
        {sel('rt-r', 'Recordings', ret.recordingsDays, RECORDING_DAYS, true, (v) => setRet({ ...ret, recordingsDays: v }), 'Screen recordings and their video files')}
        <div className="row" style={{ marginTop: 8 }}>
          {u && <button type="button" className="btn p" disabled={!changed} onClick={() => void saveRetention()}>Save</button>}
          <button type="button" className="btn" disabled={busy === 'preview'} onClick={runPreview}><Icon name="eye" size={13} />{busy === 'preview' ? 'Counting…' : 'Preview clean-up'}</button>
          <span className="note">Runs automatically every night after the shift day ends. People on legal hold are skipped.{data.retentionUpdatedAt ? ` Last changed ${td.date(data.retentionUpdatedAt, td.zone, { short: true })}.` : ''}</span>
        </div>
        {preview && (
          <div className="list" style={{ marginTop: 10 }}>
            <div className="li"><span className="note" style={{ flex: 1 }}>If the clean-up ran now ({preview.heldPeople} {preview.heldPeople === 1 ? 'person' : 'people'} on hold skipped)</span></div>
            <div className="li"><span style={{ flex: 1 }}>Screenshot images older than {preview.retention.screenshotsDays} days</span>
              <b className="mono">{'error' in preview.screenshots ? preview.screenshots.error : num(preview.screenshots.eligible)}</b></div>
            <div className="li"><span style={{ flex: 1 }}>Activity{preview.activity ? ` older than ${preview.retention.activityDays} days` : ''}</span>
              <b className="mono">{preview.activity ? `${num(preview.activity.timelineEvents)} events · ${num(preview.activity.inputWindows)} input windows · ${num(preview.activity.aiToolUsage)} AI-tool days` : 'Kept (no period set)'}</b></div>
            <div className="li"><span style={{ flex: 1 }}>Recordings{preview.recordings ? ` older than ${preview.retention.recordingsDays} days` : ''}</span>
              <b className="mono">{preview.recordings ? num(preview.recordings.recordings) : 'Kept (no period set)'}</b></div>
            <div className="li"><span className="note">Counts only; nothing was deleted. Saved settings are used, not unsaved changes.</span></div>
          </div>
        )}
      </section>
      <section className="card">
        <div className="hd"><h2>Legal holds</h2>{u && <button type="button" className="btn sm" onClick={addHold}><Icon name="plus" size={12} />Add hold</button>}</div>
        <div className="list">
          {data.holds.map((h) => (
            <div key={h.id} className="li">
              <span style={{ flex: 1 }}>
                <b style={{ fontWeight: 500 }}>{h.name}</b>
                <span className="note" style={{ display: 'block' }}>
                  {h.reason} · since {td.date(h.placed_at, td.zone, { short: true })}{h.placed_by ? ` by ${h.placed_by}` : ''}
                  {h.released_at ? ` · released ${td.date(h.released_at, td.zone, { short: true })}${h.released_by ? ` by ${h.released_by}` : ''}` : ''}
                </span>
              </span>
              {h.released_at ? <Pill tone="n">Released</Pill> : <Pill tone="b" icon="lock">On hold</Pill>}
              {u && !h.released_at && <button type="button" className="btn sm" onClick={() => releaseHold(h)}>Release</button>}
            </div>
          ))}
          {!data.holds.length && <div className="empty">No data on hold. A hold stops automatic deletion and erasure for one person.</div>}
        </div>
      </section>
    </>
  );

  const requestsTab = (
    <section className="card">
      <div className="hd"><h2>Data requests</h2><span className="note">Answer within 30 days. Employees ask from Privacy &amp; data in their portal.</span></div>
      <div className="scroll">
        <table>
          <thead><tr><th>Person</th><th>Request</th><th>Requested</th><th>Status</th><th>Age</th><th /></tr></thead>
          <tbody>
            {data.requests.map((r) => {
              const [tone, label] = STATUS[r.status] || ['n', r.status];
              const inProgress = r.kind === 'data_erasure' && r.status === 'approved' && r.erasure && !r.erasure.done;
              const held = heldIds.has(r.employeeId);
              const mine = busy === r.id;
              return (
                <tr key={r.id}>
                  <td><Who name={r.name} detail={r.email} /></td>
                  <td>{KIND_LABEL[r.kind]}{r.reason ? <span className="note" style={{ display: 'block' }}>{r.reason}</span> : null}</td>
                  <td className="mono note">{td.date(r.createdAt, td.zone, { short: true })}</td>
                  <td>
                    <Pill tone={inProgress ? 'a' : tone}>{inProgress ? 'Erasing' : label}</Pill>
                    {held && <Pill tone="b" icon="lock" style={{ marginLeft: 6 }}>On hold</Pill>}
                    {r.status !== 'pending' && (r.decisionNote || r.decidedBy) && (
                      <span className="note" style={{ display: 'block' }}>{r.decisionNote}{r.decidedBy ? ` · ${r.decidedBy}` : ''}</span>
                    )}
                  </td>
                  <td className="mono" style={{ color: r.status === 'pending' && r.ageDays > 30 ? 'var(--red)' : undefined }}>{r.ageDays} d</td>
                  <td>
                    <div className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>
                      {u && r.kind === 'data_export' && (r.status === 'pending' || r.status === 'approved') && (
                        <button type="button" className={`btn sm${r.status === 'pending' ? ' p' : ''}`} disabled={mine} onClick={() => prepareExport(r)}>
                          <Icon name="download" size={12} />{r.status === 'pending' ? 'Prepare export' : 'Download again'}
                        </button>
                      )}
                      {u && r.kind === 'data_erasure' && r.status === 'pending' && (
                        <button type="button" className="btn sm d" disabled={mine || held} title={held ? 'Release the legal hold first' : undefined} onClick={() => approveErasure(r)}>
                          {mine ? 'Erasing…' : 'Approve'}
                        </button>
                      )}
                      {u && inProgress && <button type="button" className="btn sm" disabled={mine || held} onClick={() => runErasure(r, 'continue')}>{mine ? 'Erasing…' : 'Continue erasure'}</button>}
                      {u && r.status === 'pending' && <button type="button" className="btn sm gh" disabled={mine} onClick={() => deny(r)}>Deny</button>}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {!data.requests.length && <div className="empty">{data.migrated ? 'No data requests yet.' : 'Data requests are available after the migration.'}</div>}
      </div>
    </section>
  );

  const auditTab = !canAudit
    ? <div className="card pad note">The access audit is part of the Audit log. Your role can’t open it; ask a Super Admin for Audit log access.</div>
    : (
      <>
        <section className="card">
          <div className="hd">
            <h2>Who exported whose data</h2>
            <div className="row" style={{ gap: 6 }}>
              <button type="button" className="btn sm" disabled={!audit?.length} onClick={auditCsv}><Icon name="download" size={12} />Export</button>
              <Link className="btn sm" href="/audit">Open the audit log</Link>
            </div>
          </div>
          <div className="list">
            {auditError ? <div className="empty">{auditError}</div> : !audit ? <div className="empty">Loading…</div> : audit.map((a) => (
              <div key={a.id} className="li">
                <span className="dot" style={{ background: 'var(--vio)' }} />
                <span style={{ flex: 1 }}>{exportLabel(a.exportType)}{a.target ? <span className="note"> · {a.target}</span> : null}</span>
                <span className="sub">{a.actorName || a.actorEmail || 'Unknown user'}</span>
                <span className="mono note">{td.dateTime(a.createdAt)}</span>
              </div>
            ))}
            {audit && !audit.length && !auditError && <div className="empty">No exports yet.</div>}
          </div>
        </section>
        <div className="note">The latest 25 entries. This log can’t be edited or deleted from HourKeepr.</div>
      </>
    );

  return (
    <>
      <PageHead title="Privacy &amp; compliance" sub="Notices, consent, retention, data requests and access logs in one place" />
      {!data.migrated && <MigrationNote file="migrations/20261212_insights.sql" />}
      <Chips options={TABS.map((t) => [t, t === 'Notices' && data.migrated ? pendingAck.length || undefined : t === 'Data requests' ? openRequests.length || undefined : undefined] as const)} value={tab} onChange={setTab} />
      {tab === 'Summary' && summaryTab}
      {tab === 'Notices' && noticesTab}
      {tab === 'Retention' && retentionTab}
      {tab === 'Data requests' && requestsTab}
      {tab === 'Access audit' && auditTab}
    </>
  );
}
