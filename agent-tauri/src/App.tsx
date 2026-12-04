import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { agent, canReply, on, type AgentStatus, type AlertRecord, type PortalPage, type StatusPayload, type UpdaterStatus } from './agent';
import * as I from './icons';
import { Logo, LogoTile, Mark, type MarkState } from './Mark';

type Toast = { kind: 'success' | 'error'; message: string } | null;
type Tab = 'home' | 'messages' | 'privacy' | 'settings';

/** Daily target the home progress bar measures against. */
const TARGET_MS = 9 * 3600 * 1000;

const PILL: Record<AgentStatus, { label: string; hint: string }> = {
  active: { label: 'Recording', hint: 'Your time is being recorded.' },
  break: { label: 'On break', hint: 'Recording paused. Break time is kept separately.' },
  idle: { label: 'Idle', hint: 'No keyboard or mouse activity.' },
  offline: { label: 'Not checked in', hint: 'Check in to start your workday.' },
};

function hoursMinutes(ms: number) {
  const m = Math.max(0, Math.floor(ms / 60000));
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

function clock(t: number) {
  return new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function every(sec: number) {
  if (sec < 60) return `${sec} seconds`;
  const m = Math.round(sec / 60);
  return m === 1 ? 'minute' : `${m} minutes`;
}

function untilText(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  return `${Math.round(s / 60)} min`;
}

function relativeTime(iso: string) {
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return '';
  const diff = (Date.now() - t) / 1000;
  if (diff < 60) return 'now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  return new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/** The hourglass's lower glass: Daylight while recording, amber on break or paused, grey otherwise. */
function markStateOf(checkedIn: boolean, status: AgentStatus, paused: boolean): MarkState {
  if (!checkedIn || status === 'offline') return 'offline';
  if (status === 'break' || paused) return 'break';
  return 'recording';
}

const MARK_LABEL: Record<MarkState, string> = {
  brand: 'HourKeepr',
  recording: 'HourKeepr: recording',
  break: 'HourKeepr: on break',
  offline: 'HourKeepr: not recording',
};

function hostOf(url: string) {
  try { return new URL(url).host; } catch { return url; }
}

export default function App() {
  const [ready, setReady] = useState(false);
  const [loggedIn, setLoggedIn] = useState(false);
  const [userName, setUserName] = useState('');
  const [userEmail, setUserEmail] = useState('');
  const [status, setStatus] = useState<AgentStatus>('offline');
  const [checkedIn, setCheckedIn] = useState(false);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  // Break time reported by the agent for this work session (0 / null when unknown).
  const [breaks, setBreaks] = useState({ ms: 0, openSince: null as number | null });
  const [now, setNow] = useState(Date.now());
  const [activeApp, setActiveApp] = useState('');
  const [activityPct, setActivityPct] = useState<number | null>(null);
  const [heartbeat, setHeartbeat] = useState('');
  const [loginError, setLoginError] = useState('');
  const [alerts, setAlerts] = useState<AlertRecord[]>([]);
  const [activeAlert, setActiveAlert] = useState<AlertRecord | null>(null);
  const [replyTo, setReplyTo] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('home');
  const [pending, setPending] = useState<string | null>(null);
  const [toast, setToast] = useState<Toast>(null);
  const [noticeOpen, setNoticeOpen] = useState(false);
  const [noticeText, setNoticeText] = useState('');
  const [confirmSignOut, setConfirmSignOut] = useState(false);
  const [info, setInfo] = useState({ hostname: '', serverUrl: '', appVersion: '' });
  const [capture, setCapture] = useState({ intervalSec: 0, idleAfterSec: 60, lastAt: null as number | null, paused: false });
  const [net, setNet] = useState({ offline: false, pendingEvents: null as number | null });
  const [company, setCompany] = useState<{ name: string; maintenance: string; mismatch: string; suspended: string }>({ name: '', maintenance: '', mismatch: '', suspended: '' });
  const [liveView, setLiveView] = useState(false);
  const [liveDismissed, setLiveDismissed] = useState(false);
  const [updater, setUpdater] = useState<UpdaterStatus & { error?: string; progress?: number | null }>({
    currentVersion: '', checking: false, downloaded: false,
  });

  const unread = alerts.filter((a) => !a.isRead).length;

  // Clock for the worked-time display and the next-capture countdown.
  useEffect(() => {
    if (!loggedIn) return;
    const t = setInterval(() => setNow(Date.now()), startedAt ? 1000 : 15000);
    return () => clearInterval(t);
  }, [startedAt, loggedIn]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(t);
  }, [toast]);

  const applyStatus = useCallback((d: StatusPayload) => {
    if (d.hostname || d.serverUrl || d.appVersion) {
      setInfo((p) => ({ hostname: d.hostname || p.hostname, serverUrl: d.serverUrl || p.serverUrl, appVersion: d.appVersion || p.appVersion }));
    }
    if (d.captureIntervalSec !== undefined || d.idleAfterSec !== undefined || d.lastCaptureAt !== undefined || d.capturePaused !== undefined) {
      setCapture((p) => ({
        intervalSec: d.captureIntervalSec ?? p.intervalSec,
        idleAfterSec: d.idleAfterSec ?? p.idleAfterSec,
        lastAt: d.lastCaptureAt !== undefined ? d.lastCaptureAt : p.lastAt,
        paused: d.capturePaused ?? p.paused,
      }));
    }
    if (d.offline !== undefined) setNet({ offline: d.offline, pendingEvents: d.pendingEvents ?? null });
    if (d.companyName !== undefined || d.maintenance !== undefined || d.workspaceMismatch !== undefined || d.workspaceSuspended !== undefined) {
      setCompany((p) => ({
        name: d.companyName !== undefined ? d.companyName || '' : p.name,
        maintenance: d.maintenance !== undefined ? (d.maintenance.on ? d.maintenance.message || 'HourKeepr is being updated.' : '') : p.maintenance,
        mismatch: d.workspaceMismatch !== undefined ? d.workspaceMismatch || '' : p.mismatch,
        suspended: d.workspaceSuspended !== undefined ? d.workspaceSuspended || '' : p.suspended,
      }));
    }
    if (d.liveView !== undefined) {
      setLiveView(d.liveView);
      if (!d.liveView) setLiveDismissed(false);
    }
    if (d.loggedOut) {
      setLoggedIn(false);
      setUserName('');
      setUserEmail('');
      setCheckedIn(false);
      setStartedAt(null);
      setBreaks({ ms: 0, openSince: null });
      setStatus('offline');
      setTab('home');
      if (d.error) setLoginError(d.error);
      return;
    }
    if (d.userName) { setUserName(d.userName); setLoggedIn(true); }
    if (d.userEmail) setUserEmail(d.userEmail);
    if (d.status) {
      setStatus(d.status);
      const inSession = d.workSessionActive ?? (d.status !== 'offline');
      setCheckedIn(Boolean(inSession));
      if (!inSession || d.status === 'offline') { setStartedAt(null); setBreaks({ ms: 0, openSince: null }); }
      else if (d.startedAt) setStartedAt(d.startedAt);
      else setStartedAt((prev) => prev ?? Date.now());
    }
    if (d.breakMs !== undefined || d.breakStartedAt !== undefined) {
      setBreaks((p) => ({
        ms: d.breakMs !== undefined ? d.breakMs ?? 0 : p.ms,
        openSince: d.breakStartedAt !== undefined ? d.breakStartedAt : p.openSince,
      }));
    }
    if (d.activeApp) setActiveApp(d.activeApp);
    if (typeof d.activityPct === 'number') setActivityPct(d.activityPct);
    if (d.heartbeat) setHeartbeat(new Date(d.heartbeat).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }));
  }, []);

  useEffect(() => {
    const offs = [
      on<StatusPayload>('status-changed', applyStatus),
      on<StatusPayload>('tracking-status', (d) => {
        if (d.workSessionActive === false) { setCheckedIn(false); setStartedAt(null); setBreaks({ ms: 0, openSince: null }); }
      }),
      on<AlertRecord>('new-alert', (a) => {
        setAlerts((prev) => [a, ...prev.filter((x) => x.id !== a.id)].slice(0, 50));
        if (!a.isRead) setActiveAlert(a);
      }),
      on<AlertRecord[]>('alerts-updated', (list) => setAlerts(list)),
      on<UpdaterStatus>('updater:checking', (d) => setUpdater((p) => ({ ...p, ...d, checking: true, error: '', progress: null, message: 'Checking for updates…' }))),
      on<UpdaterStatus>('updater:available', (d) => setUpdater((p) => ({ ...p, ...d, checking: false, error: '', message: d.message || `Version ${d.version ?? ''} is available` }))),
      on<UpdaterStatus>('updater:not-available', (d) => setUpdater((p) => ({ ...p, ...d, checking: false, error: '', progress: null, message: 'You are on the latest version' }))),
      on<UpdaterStatus>('updater:progress', (d) => setUpdater((p) => ({ ...p, checking: false, progress: d.percent ?? 0, message: `Downloading update ${Math.round(d.percent ?? 0)}%` }))),
      on<UpdaterStatus>('updater:downloaded', (d) => setUpdater((p) => ({ ...p, ...d, checking: false, downloaded: true, progress: null, error: '', message: `Version ${d.version ?? ''} is ready to install` }))),
      on<UpdaterStatus & { message?: string }>('updater:error', (d) => setUpdater((p) => ({ ...p, checking: false, progress: null, error: d.message || 'Update check failed' }))),
      // The supervisor service installs the update; HourKeepr restarts on its own.
      on<UpdaterStatus>('updater:installing', (d) => setUpdater((p) => ({ ...p, checking: false, downloaded: false, progress: null, error: '', message: `Installing version ${d.version ?? ''}. HourKeepr restarts in a moment.` }))),
    ];

    void Promise.all([agent.getStatus(), agent.getAlerts(), agent.updater.getStatus()]).then(([s, list, u]) => {
      applyStatus(s);
      setAlerts(list ?? []);
      setUpdater((p) => ({ ...p, ...u, message: u.downloaded ? `Version ${u.downloadedVersion ?? ''} is ready to install` : p.message }));
      setReady(true);
    }).catch(() => setReady(true));

    return () => offs.forEach((off) => off());
  }, [applyStatus]);

  const fail = (error: unknown) => setToast({ kind: 'error', message: error instanceof Error ? error.message : String(error) });

  const runAction = async (key: string, fn: () => Promise<{ ok: boolean; error?: string }>, success: string, next: AgentStatus) => {
    if (pending) return;
    setPending(key);
    try {
      const result = await fn();
      if (result?.ok === false) throw new Error(result.error || 'The action could not be completed.');
      setStatus(next);
      setCheckedIn(next !== 'offline');
      if (next === 'offline') { setStartedAt(null); setBreaks({ ms: 0, openSince: null }); }
      else setStartedAt((prev) => prev ?? Date.now());
      setToast({ kind: 'success', message: success });
    } catch (error: unknown) {
      fail(error);
    } finally {
      setPending(null);
    }
  };

  const openPortal = async (page: PortalPage) => {
    const r = await agent.openPortal(page).catch((e: unknown) => ({ ok: false, error: String(e) }));
    if (!r.ok) setToast({ kind: 'error', message: r.error || 'Could not open the browser.' });
  };

  const markRead = async (alert: AlertRecord) => {
    const updated = await agent.markAlertRead(alert.id).catch(() => null);
    setAlerts((prev) => prev.map((a) => (a.id === alert.id ? { ...(updated ?? a), isRead: true } : a)));
    setActiveAlert((prev) => (prev?.id === alert.id ? null : prev));
  };

  const openNotice = async () => {
    setNoticeText(await agent.monitoringNotice().catch(() => ''));
    setNoticeOpen(true);
  };

  const goTab = (next: Tab) => {
    setTab(next);
    if (next === 'messages') void agent.syncAlerts().then(setAlerts).catch(() => undefined);
  };

  const signOut = async () => {
    setConfirmSignOut(false);
    setPending('logout');
    try {
      const r = await agent.logout();
      if (r?.ok === false) throw new Error(r.error || 'Sign out failed.');
      setLoggedIn(false); setUserName(''); setUserEmail(''); setStatus('offline'); setCheckedIn(false); setStartedAt(null); setTab('home');
    } catch (error: unknown) {
      fail(error);
    } finally { setPending(null); }
  };

  const requestAdminStop = async () => {
    const r = await agent.requestAdminStop();
    if (!r.ok) setToast({ kind: 'error', message: r.error || 'Could not open the administrator prompt.' });
  };

  const installUpdate = async () => {
    const r = await agent.updater.install();
    if (!r.ok) setUpdater((p) => ({ ...p, error: r.error }));
  };

  if (!ready) return <div className="app" />;

  // The company name once the server has told us; until then the server host.
  const workspace = company.name || hostOf(info.serverUrl);
  const version = info.appVersion || updater.currentVersion;
  const markState = markStateOf(checkedIn, status, capture.paused);

  return (
    <div className="app agentwin">
      {!loggedIn ? (
        <SignIn error={loginError} onPrivacy={openNotice} onSubmit={async (email, password) => {
          setLoginError('');
          const r = await agent.login(email, password);
          if (r.ok) {
            setUserName(r.user?.name || 'Employee'); setUserEmail(r.user?.email || email);
            setLoggedIn(true); setStatus('offline'); setCheckedIn(false); setStartedAt(null); setTab('home');
          } else setLoginError(r.error || 'Sign in failed. Check your email and password.');
        }} />
      ) : (
        <>
          <header className="acct">
            <LogoTile state={markState} label={MARK_LABEL[markState]} />
            <div className="acct-text">
              <div className="acct-name">{userName || 'Signed in'}</div>
              <div className="note">{workspace || userEmail}</div>
            </div>
            {liveView && <span className="pill live"><span className="dot" />Live view</span>}
          </header>

          {liveView && !liveDismissed && (
            <div className="banner live" role="status">
              <span>● An admin is viewing your screen</span>
              <button className="banner-btn" onClick={() => setLiveDismissed(true)}>Dismiss</button>
            </div>
          )}
          {net.offline && (
            <div className="banner offline" role="status">
              ● Offline{net.pendingEvents ? ` · ${net.pendingEvents} event${net.pendingEvents === 1 ? '' : 's'} saved on this computer` : ' · your activity is saved on this computer'}. They’ll sync automatically.
            </div>
          )}
          {capture.paused && checkedIn && <div className="banner paused" role="status">● Screenshots paused: screen locked</div>}
          {company.mismatch && <div className="banner offline" role="alert">● {company.mismatch}</div>}
          {company.suspended && <div className="banner offline" role="alert">● {company.suspended}</div>}
          {company.maintenance && (
            <div className="banner paused" role="status">● {company.maintenance} HourKeepr keeps recording on this computer and syncs afterwards.</div>
          )}
          {updater.downloaded && (
            <div className="banner update" role="status">
              <span>{updater.message || 'An update is ready to install'}</span>
              <button className="banner-btn" onClick={installUpdate}>Restart &amp; update</button>
            </div>
          )}
          {updater.progress != null && updater.progress < 100 && <div className="progress"><span style={{ width: `${updater.progress}%` }} /></div>}

          <main className="content">
            {tab === 'home' && (
              <Home status={status} checkedIn={checkedIn} startedAt={startedAt} breaks={breaks} now={now} pending={pending} markState={markState}
                activeApp={activeApp} activityPct={activityPct} capture={capture}
                onView={() => void openPortal('me/shots')}
                onCheckIn={() => runAction('in', agent.startWork, 'You are checked in.', 'active')}
                onBreak={() => runAction('break', agent.startBreak, 'Your break has started.', 'break')}
                onEndBreak={() => runAction('endbreak', agent.endBreak, 'Welcome back. Recording resumed.', 'active')}
                onCheckOut={() => runAction('out', agent.checkout, 'You are checked out. Have a great day!', 'offline')} />
            )}
            {tab === 'messages' && (
              <Messages alerts={alerts} replyTo={replyTo} setReplyTo={setReplyTo}
                onRead={(a) => void markRead(a)}
                onInbox={() => void openPortal('me/inbox')}
                onReply={async (a, body) => {
                  const r = await agent.replyMessage(a.id, body).catch((e: unknown) => ({ ok: false, error: String(e) }));
                  if (!r.ok) { setToast({ kind: 'error', message: r.error || 'Your reply could not be sent.' }); return false; }
                  if (!a.isRead) void markRead(a);
                  setToast({ kind: 'success', message: 'Reply sent.' });
                  return true;
                }} />
            )}
            {tab === 'privacy' && (
              <Privacy intervalSec={capture.intervalSec} onNotice={openNotice}
                onDetails={() => void openPortal('me/privacy')} onTimesheet={() => void openPortal('me/time')} />
            )}
            {tab === 'settings' && (
              <Settings name={userName} email={userEmail} computer={info.hostname} version={version} workspace={workspace}
                heartbeat={heartbeat} updater={updater} signingOut={pending === 'logout'}
                onCheckUpdates={() => void agent.updater.check()} onInstall={installUpdate}
                onSignOut={() => setConfirmSignOut(true)} onAdminStop={requestAdminStop} />
            )}
          </main>

          <nav className="tabs" role="tablist" aria-label="Sections">
            {([['home', 'Home', I.Home], ['messages', 'Messages', I.Message], ['privacy', 'Privacy', I.Shield], ['settings', 'Settings', I.Menu]] as const).map(([key, label, Icon]) => (
              <button key={key} role="tab" aria-selected={tab === key} className={`tab ${tab === key ? 'on' : ''}`} onClick={() => goTab(key)}
                aria-label={key === 'messages' && unread ? `Messages, ${unread} unread` : label}>
                <Icon size={17} />{label}
                {key === 'messages' && unread > 0 && <span className="tab-badge">{unread > 9 ? '9+' : unread}</span>}
              </button>
            ))}
          </nav>
        </>
      )}

      {toast && (
        <div className={`toast ${toast.kind}`} role="status" aria-live="polite">
          {toast.kind === 'success' ? <I.Check size={16} /> : <I.Alert size={16} />}{toast.message}
        </div>
      )}

      {activeAlert && (
        <div className="scrim" role="alertdialog" aria-modal="true" aria-labelledby="alert-title">
          <div className="modal">
            <div className={`modal-icon ${activeAlert.severity === 'high' || activeAlert.severity === 'critical' ? 'red' : 'blue'}`}><I.Mail size={20} /></div>
            <div>
              <div className="eyebrow">Message from your admin</div>
              <h2 id="alert-title" style={{ marginTop: 4 }}>{activeAlert.title}</h2>
            </div>
            {activeAlert.description && activeAlert.description !== activeAlert.title && <div className="body">{activeAlert.description}</div>}
            <div className="modal-actions">
              {canReply(activeAlert) && (
                <button className="btn btn-ghost" onClick={() => { const a = activeAlert; setActiveAlert(null); setReplyTo(a.id); goTab('messages'); if (!a.isRead) void markRead(a); }}>Reply</button>
              )}
              <button className="btn btn-primary" onClick={() => markRead(activeAlert)}>{activeAlert.isRead ? 'Done' : 'Mark as read'}</button>
            </div>
          </div>
        </div>
      )}

      {noticeOpen && (
        <div className="scrim" onClick={() => setNoticeOpen(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-icon blue"><I.Shield size={20} /></div>
            <h2>What HourKeepr records</h2>
            <p>{noticeText}</p>
            <button className="btn btn-primary" onClick={() => setNoticeOpen(false)}>Got it</button>
          </div>
        </div>
      )}

      {confirmSignOut && (
        <div className="scrim" role="alertdialog" aria-modal="true" aria-labelledby="signout-title">
          <div className="modal">
            <div className="modal-icon red"><I.LogOut size={20} /></div>
            <h2 id="signout-title">Sign out of this computer?</h2>
            <p>{checkedIn ? 'You’ll be checked out first. ' : ''}You’ll need to sign in again before your next shift.</p>
            <div className="modal-actions">
              <button className="btn btn-ghost" onClick={() => setConfirmSignOut(false)}>Cancel</button>
              <button className="btn btn-danger" onClick={signOut}>Sign out</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function Home(props: {
  status: AgentStatus; checkedIn: boolean; startedAt: number | null; now: number; pending: string | null;
  markState: MarkState;
  breaks: { ms: number; openSince: number | null };
  activeApp: string; activityPct: number | null;
  capture: { intervalSec: number; lastAt: number | null; paused: boolean };
  onView: () => void; onCheckIn: () => void; onBreak: () => void; onEndBreak: () => void; onCheckOut: () => void;
}) {
  const { status, checkedIn, startedAt, breaks, now, pending, capture } = props;
  const busy = Boolean(pending);
  const spin = (key: string, text: string, idle: ReactNode) => (pending === key ? <><span className="spinner" />{text}</> : idle);
  const shown: AgentStatus = checkedIn ? status : 'offline';
  const onBreak = checkedIn && status === 'break';
  // Worked time excludes breaks (as on the web portal). During a break the
  // open break grows with the clock, so the worked time stays frozen.
  const breakTotal = checkedIn ? breaks.ms + (onBreak && breaks.openSince ? Math.max(0, now - breaks.openSince) : 0) : 0;
  const elapsed = checkedIn && startedAt ? Math.max(0, now - startedAt - breakTotal) : 0;
  const pct = Math.min(100, Math.round((elapsed / TARGET_MS) * 100));

  let shotLine: ReactNode;
  if (capture.paused) shotLine = <>Screenshots paused while the screen is locked</>;
  else if (capture.lastAt) {
    const next = capture.intervalSec > 0 ? capture.lastAt + capture.intervalSec * 1000 - now : null;
    shotLine = <>Last screenshot <b className="mono">{clock(capture.lastAt)}</b>{next !== null ? ` · next in ~${untilText(next)}` : ''}</>;
  } else shotLine = <>No screenshot yet{capture.intervalSec > 0 ? ` · one every ${every(capture.intervalSec)}` : ''}</>;

  return (
    <>
      <section className={`card hero ${onBreak ? 'on-break' : ''}`}>
        <div className="hero-top">
          <span className={`pill ${shown}`}><Mark size={14} state={props.markState} />{PILL[shown].label}</span>
          {checkedIn && startedAt ? <span className="hero-meta">since {clock(startedAt)}</span> : null}
        </div>
        <div>
          <div className={`timer ${checkedIn ? '' : 'muted'}`}>{hoursMinutes(elapsed)}</div>
          <div className="timer-label">{PILL[shown].hint}</div>
        </div>
        {checkedIn && (
          <>
            <div className="meter lg" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label="Progress toward 9 hours"><span style={{ width: `${pct}%` }} /></div>
            <div className="row-between note">
              <span>{pct}% of 9h</span>
              {startedAt ? <span>finish ≈ {clock(startedAt + breakTotal + TARGET_MS)}</span> : null}
            </div>
          </>
        )}
        {!checkedIn ? (
          <div className="actions">
            <button className="btn btn-primary btn-lg" disabled={busy} onClick={props.onCheckIn}>{spin('in', 'Checking in…', <><I.Play size={16} />Check in</>)}</button>
          </div>
        ) : (
          <div className="actions two">
            {onBreak ? (
              <button className="btn btn-primary" disabled={busy} onClick={props.onEndBreak}>{spin('endbreak', 'Ending…', 'End break')}</button>
            ) : (
              <button className="btn btn-ghost" disabled={busy} onClick={props.onBreak}>{spin('break', 'Starting…', <><I.Coffee size={16} />Start break</>)}</button>
            )}
            <button className="btn btn-dark" disabled={busy} onClick={props.onCheckOut}>{spin('out', 'Checking out…', <><I.LogOut size={16} />Check out</>)}</button>
          </div>
        )}
      </section>

      {checkedIn && (
        <div className="stats">
          <div className="card stat">
            <span className="stat-label"><I.Activity size={13} /> Activity</span>
            <span className="stat-value big">{props.activityPct === null ? '—' : `${props.activityPct}%`}</span>
          </div>
          <div className="card stat">
            <span className="stat-label"><I.Window size={13} /> Current app</span>
            <span className="stat-value" title={props.activeApp}>{props.activeApp || '—'}</span>
          </div>
        </div>
      )}

      <div className="card shot-row">
        <I.Image size={16} />
        <span className="grow">{shotLine}</span>
        <button className="btn btn-sm" onClick={props.onView}>View</button>
      </div>
    </>
  );
}

// Employees only type their email and password: the workspace (server) and the
// computer are set at install time and can't be changed here, so they aren't shown.
function SignIn({ error, onSubmit, onPrivacy }: {
  error: string;
  onSubmit: (email: string, password: string) => Promise<void>; onPrivacy: () => void;
}) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const canSubmit = email.trim().length > 3 && password.length > 0 && !busy;

  return (
    <main className="login">
      <div className="login-head">
        <Logo height={30} />
        <div>
          <h1>Sign in</h1>
          <p>Use your work email. This computer stays signed in to you.</p>
        </div>
      </div>
      <form className="form" onSubmit={async (e) => {
        e.preventDefault();
        if (!canSubmit) return;
        setBusy(true);
        try { await onSubmit(email.trim(), password); } finally { setBusy(false); }
      }}>
        <div className="field">
          <label htmlFor="email">Work email</label>
          <input id="email" className="input" type="email" autoComplete="username" autoFocus placeholder="name@company.com"
            value={email} onChange={(e) => setEmail(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="password">Password</label>
          <div className="input-wrap">
            <input id="password" className="input" type={show ? 'text' : 'password'} autoComplete="current-password" placeholder="Your password"
              value={password} onChange={(e) => setPassword(e.target.value)} />
            <button type="button" className="reveal" aria-label={show ? 'Hide password' : 'Show password'} onClick={() => setShow((v) => !v)}>
              {show ? <I.EyeOff size={17} /> : <I.Eye size={17} />}
            </button>
          </div>
        </div>
        {error && <div className="form-error" role="alert"><I.Alert size={16} /><span>{error}</span></div>}
        <button className="btn btn-primary btn-lg" type="submit" disabled={!canSubmit}>
          {busy ? <><span className="spinner" />Signing in…</> : 'Continue'}
        </button>
      </form>
      <p className="note center">Everything HourKeepr records about you, you can see. <button className="link inline" onClick={onPrivacy}>See what’s recorded</button></p>
    </main>
  );
}

function Messages({ alerts, replyTo, setReplyTo, onRead, onReply, onInbox }: {
  alerts: AlertRecord[]; replyTo: string | null; setReplyTo: (id: string | null) => void;
  onRead: (a: AlertRecord) => void; onReply: (a: AlertRecord, body: string) => Promise<boolean>; onInbox: () => void;
}) {
  const unread = alerts.filter((a) => !a.isRead).length;
  return (
    <>
      <div className="section-head">
        <h2>Messages</h2>
        <span className="count">{unread ? `${unread} unread` : alerts.length ? 'All read' : ''}</span>
        <button className="btn btn-sm" onClick={onInbox}><I.External size={13} />Inbox</button>
      </div>
      {alerts.length === 0 ? (
        <div className="empty"><I.Message size={28} />No messages yet. Messages from your admin appear here.</div>
      ) : alerts.map((a) => (
        <MessageCard key={a.id} alert={a} replying={replyTo === a.id}
          onRead={() => onRead(a)}
          onStartReply={() => { setReplyTo(a.id); if (!a.isRead) onRead(a); }}
          onCancel={() => setReplyTo(null)}
          onSend={async (body) => { const ok = await onReply(a, body); if (ok) setReplyTo(null); return ok; }} />
      ))}
    </>
  );
}

function MessageCard({ alert, replying, onRead, onStartReply, onCancel, onSend }: {
  alert: AlertRecord; replying: boolean; onRead: () => void; onStartReply: () => void; onCancel: () => void; onSend: (body: string) => Promise<boolean>;
}) {
  const [body, setBody] = useState('');
  const [sending, setSending] = useState(false);
  const high = alert.severity === 'high' || alert.severity === 'critical';
  return (
    <article className={`card msg-card ${alert.isRead ? '' : 'unread'} ${high ? 'sev-high' : ''}`}>
      <div className="row-between">
        <b className="msg-from">{alert.title}</b>
        <span className="note mono">{relativeTime(alert.sentAt)}</span>
      </div>
      {alert.description && alert.description !== alert.title && <div className="msg-body-text">{alert.description}</div>}
      {replying ? (
        <form className="reply" onSubmit={async (e) => {
          e.preventDefault();
          if (!body.trim() || sending) return;
          setSending(true);
          try { if (await onSend(body)) setBody(''); } finally { setSending(false); }
        }}>
          <label className="sr-only" htmlFor={`reply-${alert.id}`}>Reply</label>
          <textarea id={`reply-${alert.id}`} className="input textarea" autoFocus rows={3} maxLength={4000} placeholder="Write a reply…"
            value={body} onChange={(e) => setBody(e.target.value)} />
          <div className="row-end">
            <button type="button" className="btn btn-sm" onClick={onCancel} disabled={sending}>Cancel</button>
            <button type="submit" className="btn btn-sm btn-primary" disabled={!body.trim() || sending}>{sending ? <><span className="spinner" />Sending…</> : 'Send'}</button>
          </div>
        </form>
      ) : (
        <div className="row-start">
          {canReply(alert) && <button className="btn btn-sm" onClick={onStartReply}>Reply</button>}
          {!alert.isRead && <button className="btn btn-sm btn-quiet" onClick={onRead}>Mark as read</button>}
        </div>
      )}
    </article>
  );
}

function Privacy({ intervalSec, onNotice, onDetails, onTimesheet }: {
  intervalSec: number; onNotice: () => void; onDetails: () => void; onTimesheet: () => void;
}) {
  const tracked = [
    'Which apps you use, and attempts to open blocked apps or websites',
    'Active vs idle time (whether the keyboard or mouse is in use)',
    intervalSec > 0 ? `A screenshot every ${every(intervalSec)} while you’re checked in` : 'Screenshots while you’re checked in',
    'USB drives and file transfer events',
    'Your screen live, only while an admin views it (you’ll see a banner)',
  ];
  const never = ['What you type', 'Your camera or microphone'];
  return (
    <>
      <section className="card privacy">
        <b className="ok-h">Recorded</b>
        {tracked.map((t) => <span key={t} className="li"><span className="ok"><I.Check size={14} /></span>{t}</span>)}
        <b className="no-h">Never recorded</b>
        {never.map((t) => <span key={t} className="li"><span className="no"><I.X size={14} /></span>{t}</span>)}
      </section>
      <button className="btn" onClick={onDetails}><I.External size={14} />Full privacy details</button>
      <button className="btn" onClick={onTimesheet}><I.External size={14} />My timesheet</button>
      <button className="btn btn-quiet" onClick={onNotice}><I.Info size={14} />Monitoring notice</button>
    </>
  );
}

function Settings(props: {
  name: string; email: string; computer: string; version: string; workspace: string; heartbeat: string; signingOut: boolean;
  updater: UpdaterStatus & { error?: string; progress?: number | null };
  onCheckUpdates: () => void; onInstall: () => void; onSignOut: () => void; onAdminStop: () => void;
}) {
  const { updater } = props;
  return (
    <>
      <section className="card switches">
        <div className="switch-row">
          <div className="grow">
            <div className="switch-label">Start with Windows</div>
            <div className="note">Required by your company</div>
          </div>
          <button className="sw on" role="switch" aria-checked="true" aria-label="Start with Windows" disabled><i /></button>
        </div>
      </section>
      <section className="card info-card">
        Signed in as <b>{props.name || 'you'}</b>
        {props.email && <><br />{props.email}</>}
        <br />{[props.computer, props.version && `agent v${props.version}`, props.workspace && `workspace ${props.workspace}`].filter(Boolean).join(' · ')}
        {props.heartbeat && <><br />Last synced {props.heartbeat}</>}
      </section>
      {(updater.error || updater.message) && (
        <div className={`notice ${updater.error ? 'err' : ''}`} role="status">
          {updater.error ? <I.Alert size={15} /> : <I.Refresh size={15} />}<span>{updater.error || updater.message}</span>
        </div>
      )}
      {updater.downloaded ? (
        <button className="btn btn-primary" onClick={props.onInstall}>Restart &amp; update</button>
      ) : (
        <button className="btn" disabled={updater.checking} onClick={props.onCheckUpdates}>
          {updater.checking ? <><span className="spinner" />Checking…</> : <><I.Refresh size={14} />Check for updates</>}
        </button>
      )}
      <button className="btn btn-dark" disabled={props.signingOut} onClick={props.onSignOut}>
        {props.signingOut ? <><span className="spinner" />Signing out…</> : 'Sign out of this computer'}
      </button>
      <button className="btn btn-quiet" onClick={props.onAdminStop}><I.Power size={14} />Stop tracker (admin)</button>
    </>
  );
}
