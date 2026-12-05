'use client';

// Incidents (prototype pIncidents). Security events are grouped into
// incidents (same type, person or computer, and day). "Root cause by Pulse"
// becomes a fixed explanation per event type; AI analysis comes later.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore, canMonitorAll, type Role } from '@/store/auth';
import { Icon, Seg, downloadText, toCsv, useUI } from '@/components/ui';
import { useTeamDialogs, firstName } from '@/components/team';
import { incidentKey, incidentStatus } from '@/lib/incidents';
import { useTimeDisplay } from '@/lib/useTimeDisplay';
import { csvTimestamp } from '@/lib/format';
import AlertRulesCard from '@/components/AlertRulesCard';

type Event = { id: string; employeeId?: string | null; employeeName?: string | null; computerName?: string | null; eventType: string; value?: string | null; actionTaken?: string | null; createdAt: string };
type StatusRow = { incident_key: string; status: string; note?: string | null; snoozed_until?: string | null; updated_by_name?: string | null };
type Tab = 'Open' | 'Closed' | 'All';

const TYPES: Record<string, { title: string; sev: 'High' | 'Medium'; cause: string; fix: string; device?: boolean }> = {
  usb_device_connected: { title: 'USB device connected', sev: 'Medium', cause: 'A USB storage device was plugged into this computer.', fix: 'Check with the person whether the device is approved for work.' },
  network_drive_connected: { title: 'Network drive connected', sev: 'Medium', cause: 'The computer mapped a network drive.', fix: 'Confirm the drive belongs to the company.' },
  usb_mass_write: { title: 'Large write to USB', sev: 'High', cause: 'A large amount of data was written to a USB device.', fix: 'Ask what was copied and why; escalate if it was customer data.' },
  mass_copy_to_usb_detected: { title: 'Mass copy to USB', sev: 'High', cause: 'Many files were copied to a USB device in a short time.', fix: 'Ask what was copied and why; escalate if it was customer data.' },
  screenshots_missing: { title: 'Screenshots stopped', sev: 'Medium', cause: 'The agent is online but no screenshot has arrived for a while.', fix: 'Check the device on the Devices page, or ask the person to restart the agent.', device: true },
  screenshot_upload_blocked: { title: 'Screenshot uploads failing', sev: 'Medium', cause: 'Screenshots are captured but the upload is being rejected or blocked.', fix: 'Check the device’s network or firewall, then the agent version.', device: true },
  clock_tampering: { title: 'Computer clock wrong', sev: 'High', cause: 'The computer’s clock jumped away from real time, which can distort tracked hours.', fix: 'Ask the person to turn automatic time sync back on.' },
  device_enrollment_invalid: { title: 'Device credential rejected', sev: 'High', cause: 'This computer is sending a credential the server doesn’t accept, so its data is not being recorded.', fix: 'Re-approve or re-enroll the computer on the Devices page.', device: true },
  device_unassigned: { title: 'Device not assigned', sev: 'Medium', cause: 'An enrolled computer isn’t assigned to anyone, so its activity can’t be attributed.', fix: 'Assign the device to a person on the Devices page.', device: true },
};


type Incident = { key: string; type: string; who: string; employeeId?: string | null; pc: string; events: Event[]; first: string; last: string; status: string; row?: StatusRow };

export default function IncidentsPage() {
  const td = useTimeDisplay();
  const when = (v: string) => td.dateTime(v);
  const { token, user } = useAuthStore();
  const router = useRouter();
  const { modal, closeModal, toast } = useUI();
  const { message, canMessage } = useTeamDialogs();
  const canView = !!user && canMonitorAll(user.role as Role);
  const [events, setEvents] = useState<Event[]>([]);
  const [statuses, setStatuses] = useState<StatusRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<Tab>('Open');
  const [selKey, setSelKey] = useState('');

  const load = useCallback(async () => {
    if (!token) return;
    try {
      const [ev, st] = await Promise.all([
        apiFetch<Event[]>('/api/security-events?limit=500', { token, expect: 'json' }),
        apiFetch<StatusRow[]>('/api/incidents', { token, expect: 'json' }).catch(() => []),
      ]);
      setEvents((Array.isArray(ev) ? ev : []).filter((e) => TYPES[e.eventType]));
      setStatuses(Array.isArray(st) ? st : []);
    } finally { setLoading(false); }
  }, [token]);
  useEffect(() => { if (canView) void load(); }, [canView, load]);

  const incidents = useMemo(() => {
    const byKey = new Map<string, Incident>();
    const st = new Map(statuses.map((s) => [s.incident_key, s]));
    for (const e of events) {
      const key = incidentKey(e);
      const cur = byKey.get(key);
      if (cur) {
        cur.events.push(e);
        if (e.createdAt < cur.first) cur.first = e.createdAt;
        if (e.createdAt > cur.last) cur.last = e.createdAt;
      } else {
        byKey.set(key, { key, type: e.eventType, who: e.employeeName?.trim() || 'Unknown person', employeeId: e.employeeId, pc: e.computerName || '—', events: [e], first: e.createdAt, last: e.createdAt, status: 'open' });
      }
    }
    const now = Date.now();
    return [...byKey.values()].map((i) => {
      const row = st.get(i.key);
      const status = incidentStatus(row, now);
      return { ...i, row, status };
    }).sort((a, b) => b.last.localeCompare(a.last));
  }, [events, statuses]);

  const open = incidents.filter((i) => i.status === 'open');
  const list = incidents.filter((i) => tab === 'All' || (tab === 'Open' ? i.status === 'open' : i.status !== 'open'));
  const sel = list.find((i) => i.key === selKey) || list[0];
  const count = (types: string[]) => events.filter((e) => types.includes(e.eventType) && Date.now() - new Date(e.createdAt).getTime() < 86_400_000).length;

  const setStatus = async (i: Incident, status: string) => {
    if (!token) return;
    try {
      await apiFetch('/api/incidents', { token, method: 'POST', body: JSON.stringify({ key: i.key, status }), expect: 'json' });
      setStatuses((s) => [...s.filter((x) => x.incident_key !== i.key), { incident_key: i.key, status, snoozed_until: status === 'snoozed' ? new Date(Date.now() + 86_400_000).toISOString() : null, updated_by_name: user?.name }]);
      setSelKey('');
      toast(`${{ resolved: 'Resolved', snoozed: 'Snoozed for 24h', open: 'Reopened' }[status]}: ${TYPES[i.type].title} (${i.who})`);
    } catch (e: any) { toast(e?.message || 'Couldn’t update the incident', 'warn'); }
  };

  const investigate = (i: Incident) => modal({
    title: `Investigation · ${TYPES[i.type].title}`,
    body: (
      <>
        <div className="note">Event timeline</div>
        {[...i.events].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map((e) => (
          <div key={e.id} className="row" style={{ flexWrap: 'nowrap', gap: 12, padding: '6px 0', borderTop: '1px solid var(--line)' }}>
            <span className="mono note" style={{ width: 110, flex: 'none' }}>{when(e.createdAt)}</span>
            <span style={{ fontSize: 13 }}>{[TYPES[e.eventType].title, e.value, e.actionTaken].filter(Boolean).join(' · ')}</span>
          </div>
        ))}
      </>
    ),
    foot: (
      <>
        <button type="button" className="btn" onClick={closeModal}>Close</button>
        {i.status === 'open' && <button type="button" className="btn p" onClick={() => { closeModal(); void setStatus(i, 'resolved'); }}>Mark resolved</button>}
      </>
    ),
  });

  if (!canView) return <div className="card empty">Your role can’t see security incidents.</div>;

  return (
    <>
      <div className="ph">
        <div><div className="sub">USB, network drives, data transfers and agent problems · repeat alerts grouped</div><h1>Incidents</h1></div>
        <div className="row">
          <button type="button" className="btn" disabled={!incidents.length}
            onClick={() => downloadText('incidents.csv', toCsv([['Incident', 'Person', 'Device', 'Severity', 'Count', 'First', 'Last', 'Status', 'First (local)', 'Last (local)', 'Time zone'], ...incidents.map((i) => [TYPES[i.type].title, i.who, i.pc, TYPES[i.type].sev, i.events.length, csvTimestamp(i.first), csvTimestamp(i.last), i.status, when(i.first), when(i.last), td.zone])]))}>
            <Icon name="download" size={14} />Export CSV
          </button>
        </div>
      </div>

      <div className="kpis">
        <div className="kpi"><div className="l">Open incidents</div><div className="v" style={{ color: 'var(--amber)' }}>{loading ? '…' : open.length}</div><div className="d" style={{ color: 'var(--ink2)' }}>from {open.reduce((a, i) => a + i.events.length, 0)} raw alerts</div></div>
        <div className="kpi"><div className="l">USB connected (24h)</div><div className="v">{count(['usb_device_connected'])}</div></div>
        <div className="kpi"><div className="l">Network drives (24h)</div><div className="v">{count(['network_drive_connected'])}</div></div>
        <div className="kpi"><div className="l">High-risk transfers (24h)</div><div className="v">{count(['usb_mass_write', 'mass_copy_to_usb_detected'])}</div></div>
      </div>

      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%,280px),1fr))' }}>
      <div className="span2" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <Seg options={['Open', 'Closed', 'All'] as const} value={tab} onChange={(t) => { setTab(t); setSelKey(''); }} label="Show" />
        </div>

        {loading ? <div className="card empty">Loading…</div> : list.length ? list.map((i) => {
          const high = TYPES[i.type].sev === 'High';
          return (
            <button key={i.key} type="button" className="card" onClick={() => setSelKey(i.key)}
              style={{ textAlign: 'left', padding: '14px 16px', display: 'flex', gap: 14, color: 'var(--ink)', ...(sel?.key === i.key ? { borderColor: 'var(--lime)' } : {}) }}>
              <span style={{ width: 36, height: 36, borderRadius: 10, display: 'grid', placeItems: 'center', flex: 'none', background: high ? 'var(--danger-soft)' : 'var(--warning-soft)' }}>
                <Icon name="alert" size={17} color={high ? 'var(--danger)' : 'var(--warning)'} />
              </span>
              <span style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 4 }}>
                <span className="row" style={{ gap: 8 }}>
                  <b style={{ fontWeight: 600 }}>{TYPES[i.type].title}</b>
                  <span className={`pill ${high ? 'r' : 'a'}`}>{TYPES[i.type].sev}</span>
                  {i.events.length > 1 && <span className="note">×{i.events.length} grouped</span>}
                </span>
                <span className="sub">{i.who} · <span className="mono">{i.pc}</span></span>
              </span>
              <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 6 }}>
                <span className="mono note">{when(i.last)}</span>
                <span className={`pill ${i.status === 'open' ? 'r' : i.status === 'snoozed' ? 'a' : 'g'}`}>{i.status === 'open' ? 'Open' : i.status === 'snoozed' ? 'Snoozed' : 'Resolved'}</span>
              </span>
            </button>
          );
        }) : <div className="card empty">{tab === 'Open' ? 'No open incidents.' : 'No incidents here.'}</div>}

        {sel && (
          <section className="card pad" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <h2 style={{ fontSize: 18 }}>{TYPES[sel.type].title} · {sel.who}</h2>
              <span className={`pill ${sel.status === 'open' ? 'r' : sel.status === 'snoozed' ? 'a' : 'g'}`}>{sel.status === 'open' ? 'Open' : sel.status === 'snoozed' ? 'Snoozed' : 'Resolved'}</span>
            </div>
            <div className="card pad" style={{ background: 'var(--bg)' }}>
              <div className="note">What this means</div>
              <p style={{ margin: '8px 0 6px', fontSize: 13.5 }}>{TYPES[sel.type].cause}</p>
              <div style={{ fontSize: 13 }}><b style={{ color: 'var(--lime)', fontWeight: 600 }}>Suggested fix:</b> {TYPES[sel.type].fix}</div>
            </div>
            <div className="row note" style={{ gap: 16 }}>
              <span>First seen {when(sel.first)}</span><span>Last seen {when(sel.last)}</span><span>{sel.events.length} {sel.events.length === 1 ? 'alert' : 'alerts'}</span>
              {sel.row?.updated_by_name && sel.status !== 'open' && <span>by {sel.row.updated_by_name}</span>}
            </div>
            <div className="row">
              {sel.status === 'open' ? (
                <>
                  <button type="button" className="btn p" onClick={() => void setStatus(sel, 'resolved')}>Resolve</button>
                  <button type="button" className="btn" onClick={() => void setStatus(sel, 'snoozed')}>Snooze 24h</button>
                  <button type="button" className="btn" onClick={() => investigate(sel)}>Investigate</button>
                  {TYPES[sel.type].device
                    ? <button type="button" className="btn" onClick={() => router.push('/devices')}>Fix device</button>
                    : canMessage && sel.employeeId && <button type="button" className="btn" onClick={() => message({ id: sel.employeeId!, name: sel.who })}>Ask {firstName(sel.who)}</button>}
                </>
              ) : (
                <>
                  <button type="button" className="btn" onClick={() => void setStatus(sel, 'open')}>Reopen</button>
                  <button type="button" className="btn" onClick={() => investigate(sel)}>View events</button>
                </>
              )}
            </div>
          </section>
        )}
      </div>
      <AlertRulesCard />
      </div>
    </>
  );
}
