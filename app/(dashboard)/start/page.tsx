'use client';

// Get started (prototype pStart), on /api/onboarding. Steps tick themselves
// off from real data; "Mark done" stores a manual tick. "Set your working
// hours" opens the working-hours flow here and is done once it has been saved.

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore } from '@/store/auth';
import { Icon, useUI } from '@/components/ui';
import { useAccess } from '@/lib/useAccess';
import WorkingHoursFlow from '@/components/WorkingHoursFlow';

type Step = { key: string; label: string; detail: string; href: string; done: boolean; auto: boolean; manual: boolean };
const WORKING_HOURS = 'working-hours';

export default function StartPage() {
  const { token } = useAuthStore();
  const router = useRouter();
  const { toast } = useUI();
  const { access } = useAccess();
  const [serverSteps, setSteps] = useState<Step[]>([]);
  const [flowOpen, setFlowOpen] = useState(false);
  const [company, setCompany] = useState<string | null>(null);
  const [migrated, setMigrated] = useState(true);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    if (!token) return;
    try {
      const d = await apiFetch<{ steps: Step[]; migrated: boolean; companyName: string | null }>('/api/onboarding', { token, expect: 'json' });
      setSteps(d.steps); setMigrated(d.migrated); setCompany(d.companyName);
    } catch (e: any) { toast(e?.message || 'Couldn’t load setup', 'warn'); }
    finally { setLoading(false); }
  }, [token, toast]);
  useEffect(() => { void load(); }, [load]);

  const mark = async (s: Step, done: boolean) => {
    try {
      await apiFetch('/api/onboarding', { token: token || undefined, method: 'PUT', body: JSON.stringify({ key: s.key, done }), expect: 'json' });
      toast(done ? 'Marked as done' : 'Marked as not done');
      await load();
    } catch (e: any) { toast(e?.message || 'Couldn’t save', 'warn'); }
  };

  // Working hours comes first; it is done once the flow has been finished.
  const whStep: Step = {
    key: WORKING_HOURS, label: 'Set your working hours', detail: 'Company time zone, shifts, work week and who works when.',
    href: '/settings?flow=working-hours', done: !!access?.settings.workingHoursSetAt, auto: true, manual: false,
  };
  const steps = loading ? serverSteps : [whStep, ...serverSteps.filter((x) => x.key !== WORKING_HOURS)];
  const done = steps.filter((s) => s.done).length;
  const total = steps.length || 1;

  return (
    <>
      <div className="ph">
        <div><div className="sub">{company || 'Your workspace'} · setup</div><h1>Get started</h1></div>
        <div className="row"><button type="button" className="btn" onClick={() => router.push('/settings')}><Icon name="menu" size={14} />Workspace settings</button></div>
      </div>

      <section className="card pad row" style={{ gap: 20, flexWrap: 'nowrap' }}>
        <div className="ring" style={{ width: 96, height: 96 }}>
          <svg width="96" height="96" viewBox="0 0 96 96" aria-hidden="true">
            <circle cx="48" cy="48" r="40" fill="none" style={{ stroke: 'var(--line)' }} strokeWidth="9" />
            <circle cx="48" cy="48" r="40" fill="none" stroke="#D4F65A" strokeWidth="9" strokeLinecap="round" strokeDasharray={`${Math.round((done / total) * 251)} 251`} transform="rotate(-90 48 48)" />
          </svg>
          <span className="disp" style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', fontSize: 22, fontWeight: 600 }}>{loading ? '…' : `${done}/${steps.length}`}</span>
        </div>
        <div>
          <div className="disp" style={{ fontSize: 19, fontWeight: 600 }}>{!loading && done === steps.length ? 'You’re all set' : 'A few steps to a fully running workspace'}</div>
          <div className="sub">Each step ticks off by itself when you do it anywhere in the app.</div>
        </div>
      </section>

      {!migrated && <div className="card pad sub">“Mark done” needs the database update in <span className="mono">migrations/20261203_roles_settings_security.sql</span>. Steps still tick off from real data.</div>}

      {flowOpen && <WorkingHoursFlow onClose={() => setFlowOpen(false)} onDone={() => void load()} />}

      <section className="card">
        <div className="list">
          {loading ? <div className="empty">Loading…</div> : steps.map((s) => (
            <div className="li" key={s.key}>
              <span style={{ width: 28, height: 28, borderRadius: '50%', display: 'grid', placeItems: 'center', flex: 'none', ...(s.done ? { background: 'var(--lime)' } : { border: '1.5px solid var(--line2)' }) }}>
                {s.done && <Icon name="check" size={15} color="#0C0F14" />}
              </span>
              <div style={{ flex: '1 1 220px' }}>
                <div style={{ fontWeight: 500, ...(s.done ? { color: 'var(--ink2)', textDecoration: 'line-through' } : {}) }}>{s.label}</div>
                <div className="note">{s.detail}</div>
              </div>
              {s.done ? (
                <>
                  <span className="pill g">Done</span>
                  {s.key === WORKING_HOURS && <button type="button" className="btn sm gh" disabled={flowOpen} onClick={() => setFlowOpen(true)}>Review</button>}
                  {s.manual && <button type="button" className="btn sm gh" onClick={() => void mark(s, false)}>Undo</button>}
                </>
              ) : (
                <>
                  <button type="button" className="btn sm p" disabled={s.key === WORKING_HOURS && flowOpen}
                    onClick={() => (s.key === WORKING_HOURS ? setFlowOpen(true) : router.push(s.href))}>Start</button>
                  {migrated && s.key !== WORKING_HOURS && <button type="button" className="btn sm gh" onClick={() => void mark(s, true)}>Mark done</button>}
                </>
              )}
            </div>
          ))}
        </div>
      </section>
    </>
  );
}
