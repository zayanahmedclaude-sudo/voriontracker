'use client';

// Deploy the agent (prototype pDeploy). The Pulse script/email generators
// arrive with the AI phase. The Windows installer name shown in commands is the
// file the download link actually serves (agent-tauri/scripts/build-release.mjs
// publishes HourKeeprTrackerSetup.exe, plus VorionTrackerSetup.exe for old links).
// The enrollment code card (Phase 7.4 / D12) shows the code's last four
// characters and rotates it; the plain code is shown once, right after.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { apiFetch } from '@/lib/api-client';
import { canViewAgentDownload, canSendAlerts, useAuthStore, type Role } from '@/store/auth';
import { isAgentTrackedRole, normalizeRole } from '@/lib/roles';
import { Icon, Seg, Switch, initials, useUI } from '@/components/ui';
import { sendMessage } from '@/lib/useTeam';

type OS = 'Windows' | 'macOS' | 'Linux';
const WINDOWS_DOWNLOAD_URL = process.env.NEXT_PUBLIC_AGENT_WINDOWS_DOWNLOAD_URL || process.env.NEXT_PUBLIC_AGENT_WIN_URL;
// The file name people end up with after downloading, so the commands match it.
const WINDOWS_INSTALLER = (() => {
  const name = decodeURIComponent((WINDOWS_DOWNLOAD_URL || '').split(/[?#]/)[0].split('/').pop() || '');
  return /\.exe$/i.test(name) ? name : 'HourKeeprTrackerSetup.exe';
})();
type EnrollState = { migrated: boolean; hasCode: boolean; hint: string | null; required: boolean; rotatedAt: string | null; rotatedBy: string | null; canManage: boolean };
const silentCmd = (code: string) => `${WINDOWS_INSTALLER} /S /ENROLL=${code}`;
const fmtWhen = (iso: string | null) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '');
const URLS: Record<OS, string | undefined> = {
  Windows: WINDOWS_DOWNLOAD_URL,
  macOS: process.env.NEXT_PUBLIC_AGENT_MAC_URL,
  Linux: process.env.NEXT_PUBLIC_AGENT_LINUX_URL,
};
const INFO: Record<OS, { sub: string; steps: string[]; cmd: string }> = {
  Windows: { sub: 'Windows 10 and 11 · 64-bit · .exe installer', steps: ['Download the installer package.', 'Run setup with administrator access.', 'Sign in and let the device sync.'], cmd: `Start-Process .\\${WINDOWS_INSTALLER}` },
  macOS: { sub: 'Apple silicon and Intel · .dmg package', steps: ['Download the .dmg package.', 'Move the app to Applications.', 'Grant screen-recording permission after launch.'], cmd: 'open "/Volumes/HourKeepr Tracker/HourKeepr Tracker.app"' },
  Linux: { sub: 'Ubuntu and Debian · .deb package', steps: ['Download the .deb package.', 'Install it with your package manager.', 'Sign in and let the device sync.'], cmd: 'sudo dpkg -i hourkeepr-tracker.deb' },
};

export default function DeployPage() {
  const router = useRouter();
  const { token, user, hasHydrated } = useAuthStore();
  const { toast, modal, closeModal } = useUI();
  const role = normalizeRole(user?.role);
  const allowed = canViewAgentDownload(role);
  const isAdmin = role === 'superadmin' || role === 'admin';
  const canMessage = !!user && canSendAlerts(user.role as Role);
  const [os, setOs] = useState<OS>('Windows');
  const [devices, setDevices] = useState<any[] | null>(null);
  const [pending, setPending] = useState(0);
  const [people, setPeople] = useState<any[]>([]);
  const [enroll, setEnroll] = useState<EnrollState | null>(null);
  // The plain code from a rotation in this visit. Never stored or reloaded.
  const [freshCode, setFreshCode] = useState('');
  const [savingRequired, setSavingRequired] = useState(false);

  useEffect(() => {
    if (!hasHydrated) return;
    if (!user) router.replace('/login');
    else if (!allowed) router.replace('/home');
  }, [allowed, hasHydrated, router, user]);

  useEffect(() => {
    if (!token || !isAdmin) return;
    Promise.all([
      apiFetch<any[]>('/api/devices', { token, expect: 'json' }).catch(() => []),
      apiFetch<any[]>('/api/devices/pending', { token, expect: 'json' }).catch(() => []),
      apiFetch<any[]>('/api/users', { token, expect: 'json' }).catch(() => []),
    ]).then(([d, p, u]) => {
      setDevices(Array.isArray(d) ? d : []);
      setPending(Array.isArray(p) ? p.length : 0);
      setPeople((Array.isArray(u) ? u : []).filter((x) => (x.account_status || 'active') === 'active' && isAgentTrackedRole(normalizeRole(x.role))));
    });
  }, [token, isAdmin]);

  const loadEnroll = useCallback(() => {
    if (!token) return;
    apiFetch<EnrollState>('/api/agent/enrollment-code', { token, expect: 'json' }).then(setEnroll, () => setEnroll(null));
  }, [token]);
  useEffect(() => { if (allowed) loadEnroll(); }, [allowed, loadEnroll]);

  const need = useMemo(() => {
    if (!devices) return [];
    const covered = new Set(devices.filter((d) => d.status === 'active' && d.assigned_employee_id).map((d) => String(d.assigned_employee_id)));
    return people.filter((p) => !covered.has(String(p.id)));
  }, [devices, people]);

  const ready = Boolean(URLS[os]);
  const info = INFO[os];

  const copyText = (text: string, what = 'Command') => navigator.clipboard.writeText(text).then(() => toast(`${what} copied`), () => toast('Couldn’t copy. Select the text and copy it.', 'warn'));
  const copyCmd = () => copyText(info.cmd);

  const showCode = (code: string) => setTimeout(() => modal({
    title: 'Copy your enrollment code now',
    body: (
      <>
        <p className="sub" style={{ margin: 0 }}>You won’t see it again. Put it in your install script or give it to whoever installs the agent.</p>
        <input className="in mono" readOnly value={code} aria-label="Enrollment code" onFocus={(e) => e.currentTarget.select()} style={{ fontSize: 16, letterSpacing: 1 }} />
        <span className="note">Silent install</span>
        <input className="in mono" readOnly value={silentCmd(code)} aria-label="Silent install command" onFocus={(e) => e.currentTarget.select()} />
      </>
    ),
    foot: <>
      <button type="button" className="btn p" onClick={() => void copyText(code, 'Code')}><Icon name="copy" size={14} color="#0C0F14" />Copy code</button>
      <button type="button" className="btn" onClick={() => void copyText(silentCmd(code))}><Icon name="copy" size={14} />Copy command</button>
      <button type="button" className="btn" onClick={closeModal}>Done</button>
    </>,
  }), 0);

  const rotate = async (): Promise<boolean | void> => {
    try {
      const r = await apiFetch<{ code: string }>('/api/agent/enrollment-code', { token: token || undefined, method: 'POST', expect: 'json' });
      setFreshCode(r.code);
      loadEnroll();
      showCode(r.code);
    } catch (e: any) { toast(e?.message || 'Couldn’t generate a code', 'warn'); return false; }
  };
  const askRotate = () => {
    if (!enroll?.hasCode) { void rotate(); return; }
    modal({
      title: 'Rotate the enrollment code?',
      body: <>
        <p className="sub" style={{ margin: 0 }}>Devices already enrolled keep working. New installs need the new code, so update your install scripts and installer links straight after.</p>
        <p className="sub" style={{ margin: 0 }}>The current code (ending {enroll.hint}) stops working now.</p>
      </>,
      ok: 'Rotate code', danger: true,
      onOk: rotate,
    });
  };
  const toggleRequired = async (required: boolean) => {
    setSavingRequired(true);
    try {
      const r = await apiFetch<EnrollState>('/api/agent/enrollment-code', { token: token || undefined, method: 'PATCH', body: JSON.stringify({ required }), expect: 'json' });
      setEnroll((e) => (e ? { ...e, ...r } : e));
      toast(required ? 'New devices now need the enrollment code' : 'Devices can enroll without a code');
    } catch (e: any) { toast(e?.message || 'Couldn’t save', 'warn'); }
    finally { setSavingRequired(false); }
  };
  const remind = async (p: any) => {
    if (!token) return;
    try {
      await sendMessage(token, String(p.id), 'Install the HourKeepr agent', 'Please install the HourKeepr desktop agent on your work computer before your next shift. Ask your admin for the installer link if you don’t have it.', 'manager_message');
      toast(`Reminder sent to ${p.name}`);
    } catch (e: any) { toast(e?.message || 'Reminder not sent', 'warn'); }
  };

  if (!allowed) return null;

  return (
    <>
      <div className="ph"><div><div className="sub">Desktop agent · signed build</div><h1>Deploy the agent</h1></div></div>

      <ol style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(220px,1fr))', gap: 12 }}>
        {[['Download', 'Pick a platform and get the installer.'], ['Install as admin', 'The employee signs in once; the device registers itself.'], ['Approve', 'Match it to a person in Devices.']].map(([t, d], k) => (
          <li key={t} className="card pad row" style={{ flexWrap: 'nowrap', alignItems: 'flex-start', gap: 12 }}>
            <span style={{ width: 28, height: 28, borderRadius: '50%', display: 'grid', placeItems: 'center', flex: 'none', fontWeight: 600, fontSize: 13, ...(k ? { background: 'var(--s3)', color: 'var(--lime)' } : { background: 'var(--lime)', color: '#0C0F14' }) }}>{k + 1}</span>
            <div><b style={{ fontWeight: 600 }}>{t}</b><div className="sub">{d}</div></div>
          </li>
        ))}
      </ol>

      <div className="grid">
        <section className="card span2" style={{ overflow: 'hidden' }}>
          <div className="hd">
            <Seg options={['Windows', 'macOS', 'Linux'] as const} value={os} onChange={setOs} label="Platform" />
            {ready ? <span className="pill g">Available</span> : <span className="pill n">Coming soon</span>}
          </div>
          <div className="pad" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <div><div className="disp" style={{ fontSize: 18, fontWeight: 600 }}>{os}</div><div className="sub">{info.sub}</div></div>
              {ready
                ? <a className="btn p" href={URLS[os]} download><Icon name="download" size={14} color="#0C0F14" />Download installer</a>
                : <button type="button" className="btn" disabled>Not available yet</button>}
            </div>
            <ol style={{ margin: 0, paddingLeft: 20, display: 'flex', flexDirection: 'column', gap: 6, color: 'var(--ink2)' }}>
              {info.steps.map((s) => <li key={s}>{s}</li>)}
            </ol>
            <div className="fld">
              <span style={{ fontSize: 12.5, color: 'var(--ink2)', fontWeight: 500 }}>Install command</span>
              <div className="row" style={{ flexWrap: 'nowrap', background: 'var(--bg)', border: '1px solid var(--line)', borderRadius: 10, padding: '10px 10px 10px 14px' }}>
                <code className="mono" style={{ flex: 1, fontSize: 13, overflowX: 'auto', whiteSpace: 'nowrap', color: 'var(--lime)' }}>{info.cmd}</code>
                <button type="button" className="btn sm" onClick={() => void copyCmd()}><Icon name="copy" size={13} />Copy</button>
              </div>
            </div>
          </div>
        </section>

        {isAdmin && (
          <aside className="card pad" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <h2>Rollout</h2>
            {[['Enrolled devices', devices ? devices.filter((d) => d.status === 'active').length : '…'], ['Waiting for approval', devices ? pending : '…'], ['People without a device', devices ? need.length : '…']].map(([l, v]) => (
              <div key={String(l)} className="row" style={{ justifyContent: 'space-between' }}><span className="sub">{l}</span><b className="disp">{v}</b></div>
            ))}
            <div style={{ borderTop: '1px solid var(--line-soft)', paddingTop: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
              <span className="note">Still need the agent</span>
              {need.length ? need.slice(0, 8).map((p) => (
                <div key={p.id} className="row" style={{ flexWrap: 'nowrap' }}>
                  <span className="av" style={{ width: 26, height: 26, fontSize: 10 }}>{initials(p.name)}</span>
                  <span style={{ flex: 1 }}>{p.name}</span>
                  {canMessage && <button type="button" className="btn sm" onClick={() => void remind(p)}>Remind</button>}
                </div>
              )) : <span className="sub">{devices ? 'Everyone is covered.' : 'Loading…'}</span>}
              {need.length > 8 && <span className="note">and {need.length - 8} more</span>}
            </div>
            <button type="button" className="btn" onClick={() => router.push('/devices')}>Go to Devices</button>
          </aside>
        )}

        {enroll && (
          <section className="card span2">
            <div className="hd">
              <h2>Enrollment code</h2>
              {enroll.migrated && (enroll.hasCode
                ? <span className={`pill ${enroll.required ? 'g' : 'a'}`}>{enroll.required ? 'Required' : 'Optional'}</span>
                : <span className="pill n">Not set</span>)}
            </div>
            <div className="pad" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              {!enroll.migrated ? (
                <p className="sub" style={{ margin: 0 }}>Enrollment codes aren’t set up on this server yet. Until they are, any computer can ask to enroll and an admin approves it in Devices.</p>
              ) : (
                <>
                  <p className="sub" style={{ margin: 0 }}>Installers carry this code so only your company’s computers can ask to enroll. An admin still approves each one in Devices.</p>
                  <div className="row" style={{ justifyContent: 'space-between' }}>
                    <div>
                      {enroll.hasCode
                        ? <><div className="mono" style={{ fontSize: 15 }}>····-····-····-{enroll.hint}</div>
                          <div className="note">Rotated {fmtWhen(enroll.rotatedAt)}{enroll.rotatedBy ? ` by ${enroll.rotatedBy}` : ''}</div></>
                        : <div className="note">No code yet. Generate one to add it to your installers.</div>}
                    </div>
                    {enroll.canManage && (
                      <button type="button" className="btn" onClick={askRotate}>
                        <Icon name={enroll.hasCode ? 'refresh' : 'key'} size={14} />{enroll.hasCode ? 'Rotate code' : 'Generate code'}
                      </button>
                    )}
                  </div>
                  <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'nowrap', borderTop: '1px solid var(--line)', paddingTop: 12 }}>
                    <div>
                      <div>Require a code for new devices</div>
                      <div className="note">{enroll.required
                        ? 'Requests without the current code are refused.'
                        : 'Off: installers without a code (older agents) can still ask to enroll.'}</div>
                    </div>
                    <Switch on={enroll.required} label="Require a code for new devices" onChange={(v) => void toggleRequired(v)}
                      disabled={!enroll.canManage || savingRequired || (!enroll.hasCode && !enroll.required)} />
                  </div>
                  <div className="fld">
                    <span style={{ fontSize: 12.5, color: 'var(--ink2)', fontWeight: 500 }}>Silent install (Windows)</span>
                    <div className="row" style={{ flexWrap: 'nowrap', background: 'var(--bg)', border: '1px solid var(--line)', borderRadius: 10, padding: '10px 10px 10px 14px' }}>
                      <code className="mono" style={{ flex: 1, fontSize: 13, overflowX: 'auto', whiteSpace: 'nowrap', color: 'var(--lime)' }}>{silentCmd(freshCode || '<code>')}</code>
                      <button type="button" className="btn sm" onClick={() => void copyText(silentCmd(freshCode || '<code>'))}><Icon name="copy" size={13} />Copy</button>
                    </div>
                    <span className="note">{freshCode
                      ? 'Shown with the code you just generated. It won’t be shown again after you leave this page.'
                      : 'Replace <code> with your enrollment code. Only its last four characters are kept here.'}</span>
                  </div>
                </>
              )}
            </div>
          </section>
        )}
      </div>
    </>
  );
}
