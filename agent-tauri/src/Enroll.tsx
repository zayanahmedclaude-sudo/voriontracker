import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { on } from './agent';
import * as I from './icons';
import { Logo, LogoTile } from './Mark';

type Phase = 'form' | 'waiting' | 'done';

type Defaults = { server: string; enrollCode?: string; suggestedName: string; computer: string; appVersion?: string; osVersion?: string };

function windowsName(osVersion?: string) {
  if (!osVersion) return 'Windows';
  const build = Number(osVersion.split('.')[2]);
  return Number.isFinite(build) && build >= 22000 ? 'Windows 11' : 'Windows 10';
}

// First-install enrollment (replaces the NSIS "Device enrollment" page).
// The installer runs `--enroll`; the supervisor does the actual request and
// waits for an administrator to approve the device in Devices.
export default function Enroll() {
  const [name, setName] = useState('');
  const [server, setServer] = useState('');
  // The company's enrollment code (installer /ENROLL=<code>, pre-filled). It names the company; an admin still approves.
  const [code, setCode] = useState('');
  const [defaults, setDefaults] = useState<Defaults | null>(null);
  const [phase, setPhase] = useState<Phase>('form');
  const [error, setError] = useState('');
  const [progress, setProgress] = useState('');

  useEffect(() => {
    void invoke<Defaults>('enroll_defaults').then((d) => {
      setDefaults(d);
      setServer(d.server);
      setCode(d.enrollCode || '');
    });
    return on<string>('enroll-progress', (line) => setProgress(line));
  }, []);

  const computer = defaults?.computer ?? '';

  const submit = async () => {
    setError('');
    setPhase('waiting');
    const r = await invoke<{ ok: boolean; error?: string }>('enroll_device', { employeeName: name, server, enrollmentCode: code.trim() || null });
    if (r.ok) setPhase('done');
    else { setError(r.error || 'Enrollment failed.'); setPhase('form'); }
  };

  return (
    <div className="app agentwin">
      {phase === 'form' && (
        <main className="login">
          <div className="login-head">
            <Logo height={30} />
            <div>
              <h1>Set up this computer</h1>
              <p>This computer is registered to the person who uses it. Your admin approves it.</p>
            </div>
          </div>
          <form className="form" onSubmit={(e) => { e.preventDefault(); if (name.trim() && server.trim()) void submit(); }}>
            <div className="field">
              <label htmlFor="emp">Employee name</label>
              <input id="emp" className="input" autoFocus placeholder="Full name of the person using this computer" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} />
            </div>
            <div className="field">
              <label htmlFor="code">Company code</label>
              <input id="code" className="input mono" spellCheck={false} autoComplete="off" placeholder="From your admin (Deploy agent)" value={code} onChange={(e) => setCode(e.target.value)} maxLength={64} />
            </div>
            <div className="field">
              <label htmlFor="srv">Workspace server</label>
              <input id="srv" className="input" spellCheck={false} value={server} onChange={(e) => setServer(e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="pc">This computer</label>
              <input id="pc" className="input mono" value={computer} readOnly tabIndex={-1} />
            </div>
            {error && <div className="form-error" role="alert"><I.Alert size={16} /><span>{error}</span></div>}
            <button className="btn btn-primary btn-lg" type="submit" disabled={!name.trim() || !server.trim()}>Continue</button>
          </form>
          <p className="note center">An administrator must approve this computer in <b>Devices</b> within 15 minutes.</p>
        </main>
      )}

      {phase === 'waiting' && (
        <main className="pending">
          <span className="spin" aria-hidden="true" />
          <h1>Waiting for approval</h1>
          <p className="sub">
            Your admin needs to approve <b className="mono">{computer || 'this computer'}</b> for <b>{name.trim()}</b> in <b>Devices</b>. This window updates when it’s done.
          </p>
          <div className="card info-card">
            Your admin sees: <b>{name.trim()}</b> · {computer} · {windowsName(defaults?.osVersion)}{defaults?.appVersion ? ` · agent v${defaults.appVersion}` : ''}
          </div>
          {progress && <div className="note mono progress-line" role="status" aria-live="polite">{progress}</div>}
        </main>
      )}

      {phase === 'done' && (
        <main className="pending">
          <LogoTile large state="recording" label="HourKeepr: approved" />
          <h1>Computer approved</h1>
          <p className="sub">This computer is enrolled. HourKeepr will start automatically.</p>
          <button className="btn btn-primary btn-lg full" onClick={() => void invoke('enroll_finish')}>Finish setup</button>
        </main>
      )}
    </div>
  );
}
