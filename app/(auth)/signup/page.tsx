'use client';

// Create a workspace (prototype wizard WZ: Your company → Shifts → Tracking and
// privacy → Invite your team → Install the agent). Phase 7.5 self sign-up.

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore } from '@/store/auth';
import { AuthShell, AuthError, PasswordField } from '@/components/AuthShell';
import { DAY_SHORT, allZones, browserZone as detectZone, regionWorkDays, zoneLabel } from '@/lib/working-hours';

const STEPS = ['Your company', 'Shifts', 'Tracking and privacy', 'Invite your team', 'Install the agent'];
const REGIONS = ['Asia · Karachi', 'Middle East · Dubai', 'Europe · Frankfurt', 'US · Virginia', 'Asia · Singapore'];
const toMin = (t: string) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };

type Info = { open: boolean; approval: boolean; trialDays: number; workEmailOnly: boolean };
type Done = { kind: 'created'; code: string | null; invited: number } | { kind: 'pending'; message: string };

const toAuthUser = (u: any) => ({ id: u.id, name: u.name || u.full_name, email: u.email, role: u.role, teamId: u.teamId ?? u.department_id ?? null });

export default function SignupPage() {
  const router = useRouter();
  const { setAuth } = useAuthStore();
  const [info, setInfo] = useState<Info | null>(null);
  const [step, setStep] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [show, setShow] = useState(false);
  const [done, setDone] = useState<Done | null>(null);
  const browserZone = useMemo(() => detectZone() || 'UTC', []);
  const [d, setD] = useState({
    company: '', ownerName: '', ownerEmail: '', password: '', region: REGIONS[0],
    timezone: '', shiftStart: '09:00', shiftEnd: '18:00', workDays: [1, 2, 3, 4, 5] as number[],
    interval: '10', blur: true, ai: true, invites: '', inviteRole: 'employee',
  });
  const set = (k: keyof typeof d) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
    setD((x) => ({ ...x, [k]: e.target.type === 'checkbox' ? (e.target as HTMLInputElement).checked : e.target.value }));
  const zones = useMemo(() => allZones(), []);
  // Work days follow the region of the chosen zone (e.g. Sun–Thu in the Gulf) until the person changes them.
  const [daysTouched, setDaysTouched] = useState(false);

  useEffect(() => {
    apiFetch<Info>('/api/signup', { expect: 'json' }).then(setInfo).catch(() => setInfo({ open: false, approval: true, trialDays: 14, workEmailOnly: true }));
  }, []);
  useEffect(() => { setD((x) => (x.timezone ? x : { ...x, timezone: browserZone, workDays: regionWorkDays(browserZone) })); }, [browserZone]);
  const pickZone = (z: string) => setD((x) => ({ ...x, timezone: z, workDays: daysTouched ? x.workDays : regionWorkDays(z) }));
  const toggleDay = (day: number) => { setDaysTouched(true); setD((x) => ({ ...x, workDays: x.workDays.includes(day) ? x.workDays.filter((v) => v !== day) : [...x.workDays, day].sort() })); };
  const overnight = /^\d\d:\d\d$/.test(d.shiftStart) && /^\d\d:\d\d$/.test(d.shiftEnd) && toMin(d.shiftEnd) <= toMin(d.shiftStart);
  const shiftHours = (() => { const a = toMin(d.shiftStart), b = toMin(d.shiftEnd); const m = b > a ? b - a : b + 1440 - a; return Number.isFinite(m) ? m / 60 : 0; })();

  function check(s: number) {
    if (s === 0) {
      if (!d.company.trim() || !d.ownerName.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(d.ownerEmail.trim())) return 'Add your company, name and work email';
      if (d.password.length < 8) return 'Choose a password with at least 8 characters';
    }
    if (s === 1) {
      if (!/^\d\d:\d\d$/.test(d.shiftStart) || !/^\d\d:\d\d$/.test(d.shiftEnd)) return 'Pick when the shift starts and ends';
      if (d.shiftStart === d.shiftEnd) return 'The shift can’t start and end at the same time';
      if (!d.workDays.length) return 'Pick at least one working day';
    }
    return '';
  }

  async function submit(skipInvites = false) {
    setBusy(true); setError('');
    try {
      const res = await apiFetch<Response>('/api/signup', {
        method: 'POST',
        body: JSON.stringify({
          company: d.company, ownerName: d.ownerName, ownerEmail: d.ownerEmail, password: d.password, region: d.region,
          timezone: d.timezone || browserZone, shiftStart: d.shiftStart, shiftEnd: d.shiftEnd,
          workDays: d.workDays,
          screenshotIntervalSec: d.interval === 'Off' ? null : Number(d.interval) * 60,
          blurScreenshots: d.blur, aiEnabled: d.ai,
          invites: skipInvites ? '' : d.invites, inviteRole: d.inviteRole,
        }),
      });
      const j = await res.json();
      if (!res.ok) { setError(j.error || 'Couldn’t create the workspace'); if (res.status === 409 || res.status === 400) setStep(0); return; }
      const data = j.data || j;
      if (data.status === 'pending') { setDone({ kind: 'pending', message: data.message }); return; }
      setAuth(data.session.token, toAuthUser(data.session.user));
      setDone({ kind: 'created', code: data.enrollmentCode || null, invited: data.invited || 0 });
      setStep(4);
    } catch {
      setError('Network error. Please try again.');
    } finally { setBusy(false); }
  }

  function next() {
    const problem = check(step);
    if (problem) { setError(problem); return; }
    setError('');
    if (step === 3) { void submit(); return; }
    setStep(step + 1);
  }

  if (!info) return <AuthShell showLogin><span className="spin" aria-label="Loading" /></AuthShell>;
  if (!info.open) {
    return (
      <AuthShell showLogin>
        <h1 style={{ fontSize: 26, margin: 0 }}>Sign-up is closed</h1>
        <p className="sub" style={{ margin: 0 }}>New workspaces are set up by the HourKeepr team right now. Ask us for one, or sign in if your company already uses HourKeepr.</p>
        <Link className="btn p" href="/login" style={{ height: 46 }}>Log in</Link>
      </AuthShell>
    );
  }
  if (done?.kind === 'pending') {
    return (
      <AuthShell showLogin>
        <h1 style={{ fontSize: 26, margin: 0 }}>Request received</h1>
        <p className="sub" style={{ margin: 0 }}>{done.message}</p>
        <Link className="btn" href="/login" style={{ height: 46 }}>Back to log in</Link>
      </AuthShell>
    );
  }

  const slugCmd = `HourKeeprSetup.exe /S /ENROLL=${done?.kind === 'created' && done.code ? done.code : '<your company code>'}`;
  return (
    <AuthShell showLogin>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <div style={{ display: 'flex', gap: 4 }} aria-hidden="true">
          {STEPS.map((x, i) => <span key={x} style={{ flex: 1, height: 4, borderRadius: 2, background: i <= step ? 'var(--lime)' : 'var(--line2)' }} />)}
        </div>
        <div>
          <div className="note">Create a workspace · {step + 1} of {STEPS.length}</div>
          <h1 style={{ fontSize: 24, margin: '4px 0 0' }}>{STEPS[step]}</h1>
        </div>
        {error && <AuthError>{error}</AuthError>}

        {step === 0 && <>
          <div className="fld"><label htmlFor="wz-c">Company name</label><input id="wz-c" className="in" value={d.company} onChange={set('company')} placeholder="e.g. Orbit Health" autoComplete="organization" /></div>
          <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit,minmax(160px,1fr))', gap: 10 }}>
            <div className="fld"><label htmlFor="wz-n">Your name</label><input id="wz-n" className="in" value={d.ownerName} onChange={set('ownerName')} autoComplete="name" /></div>
            <div className="fld"><label htmlFor="wz-e">Work email</label><input id="wz-e" className="in" type="email" value={d.ownerEmail} onChange={set('ownerEmail')} placeholder="you@company.com" autoComplete="email" /></div>
          </div>
          <div className="fld"><label htmlFor="wz-pw">Create a password</label>
            <PasswordField id="wz-pw" value={d.password} onChange={(v) => setD((x) => ({ ...x, password: v }))} placeholder="At least 8 characters" show={show} onToggle={() => setShow(!show)} autoComplete="new-password" />
          </div>
          <div className="fld"><label htmlFor="wz-r">Data region</label><select id="wz-r" className="in" value={d.region} onChange={set('region')}>{REGIONS.map((o) => <option key={o}>{o}</option>)}</select></div>
          {info.workEmailOnly && <div className="note">Use your company email. Personal addresses like Gmail aren’t accepted.</div>}
        </>}

        {step === 1 && <>
          <div className="fld"><label htmlFor="wz-tz">Company time zone</label>
            <select id="wz-tz" className="in" value={d.timezone || browserZone} onChange={(e) => pickZone(e.target.value)}>
              {zones.map((z) => <option key={z} value={z}>{zoneLabel(z)}</option>)}
            </select>
          </div>
          <div className="grid" style={{ gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div className="fld"><label htmlFor="wz-s">Main shift starts</label><input id="wz-s" className="in" type="time" step={300} value={d.shiftStart} onChange={set('shiftStart')} /></div>
            <div className="fld"><label htmlFor="wz-en">Main shift ends</label><input id="wz-en" className="in" type="time" step={300} value={d.shiftEnd} onChange={set('shiftEnd')} /></div>
          </div>
          <fieldset className="fld" style={{ border: 0, padding: 0, margin: 0 }}>
            <legend style={{ fontSize: 13, marginBottom: 6 }}>Work days</legend>
            <div className="row" style={{ gap: 6 }}>
              {[1, 2, 3, 4, 5, 6, 0].map((day) => (
                <button key={day} type="button" className={`btn sm${d.workDays.includes(day) ? ' p' : ''}`} aria-pressed={d.workDays.includes(day)} onClick={() => toggleDay(day)}>{DAY_SHORT[day]}</button>
              ))}
            </div>
          </fieldset>
          <div className="note">
            {shiftHours ? `${shiftHours % 1 ? shiftHours.toFixed(1) : shiftHours}-hour shift${overnight ? ', overnight (ends the next morning)' : ''}. ` : ''}
            This is your company’s main shift. After sign-up, <b>Get started → Set your working hours</b> adds more: night and day shifts, different hours per team, and US or UK client hours in the client’s own time zone.
          </div>
        </>}

        {step === 2 && <>
          <div className="fld"><label htmlFor="wz-i">Screenshot every</label>
            <select id="wz-i" className="in" value={d.interval} onChange={set('interval')}>{['5', '10', '15', 'Off'].map((o) => <option key={o} value={o}>{o === 'Off' ? 'Off' : `${o} minutes`}</option>)}</select>
          </div>
          <label className="row" style={{ gap: 8, fontSize: 13.5 }}><input type="checkbox" checked={d.blur} onChange={set('blur')} /> Blur emails, card numbers and customer names</label>
          <label className="row" style={{ gap: 8, fontSize: 13.5 }}><input type="checkbox" checked={d.ai} onChange={set('ai')} /> Turn on Pulse AI briefings and suggestions</label>
          <div className="aicard" style={{ fontSize: 13 }}>Employees always get a plain-language page explaining what’s tracked, and a notice whenever their screen is viewed live.</div>
        </>}

        {step === 3 && <>
          <div className="fld"><label htmlFor="wz-m">Email addresses, one per line</label><textarea id="wz-m" className="in" rows={5} value={d.invites} onChange={set('invites')} placeholder={'ali@company.com\nsara@company.com'} /></div>
          <div className="fld"><label htmlFor="wz-ro">Invite them as</label>
            <select id="wz-ro" className="in" value={d.inviteRole} onChange={set('inviteRole')}>{[['employee', 'Employee'], ['admin', 'Admin'], ['hr', 'HR'], ['qa', 'QA']].map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
          </div>
          <div className="note">You can skip this and invite people later from People.{info.approval ? ' HourKeepr reviews new workspaces by hand; invitations go out once yours is approved.' : ` Your ${info.trialDays}-day trial starts now. No card needed.`}</div>
        </>}

        {step === 4 && done?.kind === 'created' && <>
          <p className="sub" style={{ margin: 0 }}>Your workspace is ready{done.invited ? ` and ${done.invited} invitation${done.invited === 1 ? ' was' : 's were'} sent` : ''}. Each person installs the desktop agent once; their computer then appears in Devices for you to approve.</p>
          <div className="row" style={{ flexWrap: 'nowrap', background: 'var(--bg)', border: '1px solid var(--line)', borderRadius: 10, padding: '10px 10px 10px 14px' }}>
            <code className="mono" style={{ flex: 1, fontSize: 12.5, color: 'var(--lime)', overflowX: 'auto', whiteSpace: 'nowrap' }}>{slugCmd}</code>
            <button type="button" className="btn sm" onClick={() => navigator.clipboard?.writeText(slugCmd)}>Copy</button>
          </div>
          <div className="note">This company code is shown only now. You can make a new one any time in Deploy agent.</div>
          <button type="button" className="btn p" style={{ height: 46 }} onClick={() => router.replace('/start')}>Go to my workspace</button>
        </>}

        {step < 4 && (
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            {step > 0 ? <button type="button" className="btn" onClick={() => { setError(''); setStep(step - 1); }}>Back</button> : <Link className="btn" href="/login">Cancel</Link>}
            {step === 3 && <button type="button" className="btn gh" onClick={() => { void submit(true); }} disabled={busy}>Skip</button>}
            <button type="button" className="btn p" onClick={next} disabled={busy}>{busy ? 'Creating…' : step === 3 ? 'Create workspace' : 'Continue'}</button>
          </div>
        )}
      </div>
    </AuthShell>
  );
}
