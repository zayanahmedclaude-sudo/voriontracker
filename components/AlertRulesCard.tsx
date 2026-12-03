'use client';

// Incidents → Alert rules (prototype pIncidents aside): choose which events
// notify admins. Events and incidents are recorded either way.

import { useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore } from '@/store/auth';
import { useAccess } from '@/lib/useAccess';
import { Switch, useUI } from '@/components/ui';

type Rule = { key: string; label: string; description: string; enabled: boolean };

export default function AlertRulesCard() {
  const { token } = useAuthStore();
  const { can } = useAccess();
  const { toast } = useUI();
  const [rules, setRules] = useState<Rule[] | null>(null);
  const [migrated, setMigrated] = useState(true);
  const [busy, setBusy] = useState('');
  const canEdit = can('incidents', 'u');

  useEffect(() => {
    if (!token) return;
    let live = true;
    apiFetch<{ migrated: boolean; rules: Rule[] }>('/api/alert-rules', { token, expect: 'json' })
      .then((d) => { if (!live) return; setRules(Array.isArray(d?.rules) ? d.rules : []); setMigrated(d?.migrated !== false); })
      .catch(() => { if (live) setRules([]); });
    return () => { live = false; };
  }, [token]);

  const toggle = async (r: Rule, enabled: boolean) => {
    if (!token) return;
    setBusy(r.key);
    setRules((list) => list?.map((x) => (x.key === r.key ? { ...x, enabled } : x)) || list);
    try {
      await apiFetch('/api/alert-rules', { token, method: 'PUT', body: JSON.stringify({ key: r.key, enabled }), expect: 'json' });
      toast(`${enabled ? 'Alerts on' : 'Alerts off'}: ${r.label}`);
    } catch (e: any) {
      setRules((list) => list?.map((x) => (x.key === r.key ? { ...x, enabled: !enabled } : x)) || list);
      toast(e?.message || 'Couldn’t change the rule', 'warn');
    } finally { setBusy(''); }
  };

  return (
    <aside className="card pad" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <h2>Alert rules</h2>
      <p className="note" style={{ margin: '2px 0 8px' }}>
        Choose which events notify admins. Events are still recorded here when a rule is off.
        {!migrated && <> <span style={{ color: 'var(--amber)' }}>Migration needed: every rule is on until the Phase 6 database update.</span></>}
      </p>
      {rules === null ? <div className="note">Loading…</div> : rules.length ? rules.map((r, k) => (
        <div key={r.key} className="row" style={{ flexWrap: 'nowrap', padding: '8px 0', ...(k ? { borderTop: '1px solid var(--line)' } : {}) }}>
          <span style={{ flex: 1, fontSize: 13.5 }} title={r.description}>{r.label}</span>
          <Switch on={r.enabled} label={r.label} disabled={!canEdit || !migrated || busy === r.key} onChange={(v) => void toggle(r, v)} />
        </div>
      )) : <div className="note">Couldn’t load the alert rules.</div>}
    </aside>
  );
}
