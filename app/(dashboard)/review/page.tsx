'use client';

// Review queue (prototype pReview). "Pulse triage" becomes the reviewer's
// own note and evidence; AI triage arrives in the AI phase.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore, canSendAlerts, type Role } from '@/store/auth';
import { Icon, Seg, downloadText, toCsv, useUI, type Tone } from '@/components/ui';
import { sendMessage } from '@/lib/useTeam';
import { firstName } from '@/components/team';
import { useTimeDisplay } from '@/lib/useTimeDisplay';
import { csvTimestamp, zoneShort } from '@/lib/format';
import { Lightbox } from '@/components/Lightbox';

type Flag = {
  id: string; comment: string; pdf_url?: string | null; pdf_name?: string | null; email_to?: string[]; email_sent_at?: string | null;
  created_at: string; screenshot_url?: string | null; captured_at: string; employee_id: string; employee_name: string;
  flagged_by_name: string; status?: string | null; resolved_at?: string | null; resolution_note?: string | null; resolved_by_name?: string | null;
};
type Tab = 'Open' | 'Done' | 'All';

const STATUS: Record<string, [string, Tone]> = {
  open: ['Open', 'r'], resolved: ['Resolved', 'g'], dismissed: ['Dismissed', 'n'], escalated: ['Escalated', 'vv'],
};
const st = (f: Flag) => (f.status && STATUS[f.status] ? f.status : 'open');

export default function ReviewPage() {
  const td = useTimeDisplay();
  const when = (v: string) => td.dateTime(v);
  const { token, user } = useAuthStore();
  const { modal, toast } = useUI();
  const canMessage = !!user && canSendAlerts(user.role as Role);
  const [flags, setFlags] = useState<Flag[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [tab, setTab] = useState<Tab>('Open');
  const [selId, setSelId] = useState('');
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [full, setFull] = useState(false);
  const closeFull = useCallback(() => setFull(false), []);

  const load = useCallback(async () => {
    if (!token) return;
    try {
      const data = await apiFetch<Flag[]>('/api/screenshot-flags', { token, expect: 'json' });
      setFlags(Array.isArray(data) ? data : []);
      setError('');
    } catch (e: any) {
      setError(e?.message || 'Couldn’t load the review queue');
    } finally { setLoading(false); }
  }, [token]);
  useEffect(() => { void load(); }, [load]);

  const openCount = flags.filter((f) => st(f) === 'open').length;
  const list = useMemo(() => flags.filter((f) => tab === 'All' || (tab === 'Open' ? st(f) === 'open' : st(f) !== 'open')), [flags, tab]);
  const sel = list.find((f) => f.id === selId) || list[0];

  useEffect(() => {
    if (sel) setDraft(`Hi ${firstName(sel.employee_name)}, a screenshot from ${when(sel.captured_at)} ${zoneShort(td.zone)} needs a quick look. Can we chat for two minutes?`);
  }, [sel?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const setStatus = async (f: Flag, status: string, note?: string) => {
    if (!token) return false;
    setBusy(true);
    try {
      await apiFetch(`/api/screenshot-flags/${f.id}`, { token, method: 'PATCH', body: JSON.stringify({ status, note }), expect: 'json' });
      setFlags((cur) => cur.map((x) => x.id === f.id ? { ...x, status, resolution_note: note ?? null, resolved_at: status === 'open' ? null : new Date().toISOString(), resolved_by_name: status === 'open' ? null : user?.name } : x));
      setSelId('');
      return true;
    } catch (e: any) {
      toast(e?.message || 'Couldn’t update the flag', 'warn');
      return false;
    } finally { setBusy(false); }
  };

  const resolve = async () => {
    if (!sel || !token) return;
    const msg = draft.trim();
    if (msg && canMessage) {
      try { await sendMessage(token, sel.employee_id, 'About a flagged screenshot', msg, 'manager_message'); }
      catch (e: any) { toast(e?.message || 'Message not sent', 'warn'); return; }
    }
    if (await setStatus(sel, 'resolved', msg || undefined)) toast(msg && canMessage ? `Message sent to ${sel.employee_name} and flag resolved` : 'Flag resolved');
  };

  const escalate = () => {
    if (!sel) return;
    modal({
      title: 'Escalate to HR?',
      body: (
        <>
          <p className="sub" style={{ margin: 0 }}>HR gets the screenshot, the QA note and your note. {sel.employee_name} isn’t notified.</p>
          <div className="fld"><label htmlFor="esc-note">Note for HR</label><textarea id="esc-note" className="in" name="note" rows={3} /></div>
        </>
      ),
      ok: 'Escalate',
      onOk: async (v) => {
        const ok = await setStatus(sel, 'escalated', String(v.note || '') || undefined);
        if (ok) toast(`Escalated to HR: ${sel.employee_name}`);
        return ok;
      },
    });
  };

  const exportOne = (f: Flag) => downloadText(`flag-${f.id.slice(0, 8)}.csv`, toCsv([
    ['Employee', 'QA note', 'Flagged by', 'Captured', 'Flagged', 'Status', 'Resolution note', 'Screenshot', 'Captured (local)', 'Flagged (local)', 'Time zone'],
    [f.employee_name, f.comment, f.flagged_by_name, csvTimestamp(f.captured_at), csvTimestamp(f.created_at), STATUS[st(f)][0], f.resolution_note, f.screenshot_url, when(f.captured_at), when(f.created_at), td.zone],
  ]));

  return (
    <>
      <div className="ph">
        <div><div className="sub">Flags from QA · {loading ? 'loading…' : `${openCount} open`}</div><h1>Review queue</h1></div>
        <div className="row"><Seg options={['Open', 'Done', 'All'] as const} value={tab} onChange={(t) => { setTab(t); setSelId(''); }} label="Show" /></div>
      </div>

      {error && <div className="card empty" style={{ color: 'var(--danger)' }}>{error}</div>}

      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%,260px),1fr))' }}>
        <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {loading ? <div className="card empty">Loading…</div> : list.length ? list.map((f) => {
            const [label, tone] = STATUS[st(f)];
            return (
              <button key={f.id} type="button" className="card" onClick={() => setSelId(f.id)}
                style={{ textAlign: 'left', padding: 14, display: 'flex', flexDirection: 'column', gap: 8, color: 'var(--ink)', ...(sel?.id === f.id ? { borderColor: 'var(--lime)' } : {}) }}>
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <b style={{ fontWeight: 600 }}>{f.employee_name}</b>
                  {st(f) === 'open' ? <span className="pill vv">QA flag</span> : <span className={`pill ${tone}`}>{label}</span>}
                </div>
                <span className="sub" style={{ display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{f.comment || 'No note'}</span>
                <span className="row note" style={{ justifyContent: 'space-between' }}><span>{f.flagged_by_name}</span><span className="mono">{when(f.created_at)}</span></span>
              </button>
            );
          }) : <div className="card empty">{tab === 'Open' ? 'Queue is clear. Nice work.' : 'Nothing here yet.'}</div>}
        </section>

        {sel && (
          <section className="card span2" style={{ overflow: 'hidden' }}>
            <div className="scr" style={{ aspectRatio: '16/7', padding: 0 }}>
              {sel.screenshot_url
                ? <img src={sel.screenshot_url} alt={`Flagged screenshot of ${sel.employee_name}`} title="Click to view full screen" onClick={() => setFull(true)} style={{ width: '100%', height: '100%', objectFit: 'contain', cursor: 'zoom-in' }} />
                : <div className="note" style={{ flex: 1, display: 'grid', placeItems: 'center' }}>Screenshot unavailable</div>}
              <span className="mono note" style={{ position: 'absolute', right: 14, bottom: 14, background: 'rgba(11,13,18,.85)', padding: '3px 8px', borderRadius: 5 }}>{when(sel.captured_at)}</span>
            </div>
            <div className="pad" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <div>
                  <div className="disp" style={{ fontSize: 19, fontWeight: 600 }}>{sel.employee_name}</div>
                  <div className="note">Flagged by {sel.flagged_by_name} · {when(sel.created_at)}</div>
                </div>
                <span className={`pill ${STATUS[st(sel)][1]}`}>{STATUS[st(sel)][0]}</span>
              </div>

              <div className="card pad" style={{ background: 'var(--bg)' }}>
                <div className="note">QA note</div>
                <p style={{ margin: '8px 0', fontSize: 13.5, lineHeight: 1.55, whiteSpace: 'pre-line' }}>{sel.comment || 'No note added.'}</p>
                <div className="row sub" style={{ gap: 16 }}>
                  {sel.pdf_url && <a href={sel.pdf_url} target="_blank" rel="noreferrer">{sel.pdf_name || 'Attached PDF'}</a>}
                  {sel.email_sent_at && <span>Report emailed {when(sel.email_sent_at)}{sel.email_to?.length ? ` to ${sel.email_to.join(', ')}` : ''}</span>}
                  {sel.screenshot_url && <button type="button" className="btn sm" onClick={() => setFull(true)}>Open full size</button>}
                </div>
                {st(sel) !== 'open' && (
                  <div className="note" style={{ marginTop: 8 }}>
                    {STATUS[st(sel)][0]} by {sel.resolved_by_name || 'a reviewer'}{sel.resolved_at ? ` · ${when(sel.resolved_at)}` : ''}{sel.resolution_note ? ` · “${sel.resolution_note}”` : ''}
                  </div>
                )}
              </div>

              {st(sel) === 'open' && canMessage && (
                <div className="fld">
                  <label htmlFor="draft">Message to {firstName(sel.employee_name)} <span className="note">· optional, sent when you resolve</span></label>
                  <textarea id="draft" className="in" rows={3} value={draft} onChange={(e) => setDraft(e.target.value)} />
                </div>
              )}

              <div className="row">
                {st(sel) === 'open' ? (
                  <>
                    <button type="button" className="btn p" disabled={busy} onClick={() => void resolve()}>{draft.trim() && canMessage ? 'Send and resolve' : 'Resolve'}</button>
                    <button type="button" className="btn" disabled={busy} onClick={() => void setStatus(sel, 'dismissed').then((ok) => ok && toast(`Flag dismissed: ${sel.employee_name}`))}>Dismiss</button>
                    <button type="button" className="btn" disabled={busy} onClick={escalate}>Escalate to HR</button>
                  </>
                ) : (
                  <button type="button" className="btn" disabled={busy} onClick={() => void setStatus(sel, 'open').then((ok) => ok && toast('Flag reopened'))}>Reopen</button>
                )}
                <button type="button" className="btn" onClick={() => exportOne(sel)}><Icon name="download" size={14} />Export</button>
              </div>
            </div>
          </section>
        )}
      </div>
      {full && sel?.screenshot_url && <Lightbox src={sel.screenshot_url} alt={`Flagged screenshot of ${sel.employee_name}`} caption={`${sel.employee_name} · ${when(sel.captured_at)}`} onClose={closeFull} />}
    </>
  );
}
