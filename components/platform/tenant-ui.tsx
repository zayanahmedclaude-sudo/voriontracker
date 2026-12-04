'use client';

import { useEffect, useRef, useState } from 'react';
import { Pill, useUI } from '@/components/ui';
import { pfetch } from '@/lib/platform/client';

export type Usage = { seatsUsed: number | null; devices: number | null; agentsOnline: number | null; screenshotsThisMonth: number | null; lastActivity: string | null } | null;
export type Tenant = {
  id: string; name: string; slug: string | null; status: 'trial' | 'active' | 'suspended' | 'closed'; plan: string | null;
  seat_limit: number | null; region: string; trial_ends_at: string | null; created_at: string;
  suspended_at: string | null; suspended_reason: string | null; owner_name: string | null; owner_email: string | null;
  ai_enabled: boolean | null; live_view_enabled: boolean | null; screenshots_enabled: boolean | null; usb_monitoring_enabled: boolean | null;
  screenshot_retention_days: number | null; update_ring?: 'early' | 'stable' | 'paused'; usage: Usage;
};

export const daysLeft = (iso: string | null) => (iso ? Math.max(0, Math.ceil((new Date(iso).getTime() - Date.now()) / 86_400_000)) : 0);
export const regionLabel = (r: string) => (r === 'default' ? 'Default region' : r);
export const overSeats = (t: Tenant) => t.seat_limit != null && t.usage?.seatsUsed != null && t.usage.seatsUsed > t.seat_limit;

export function TenantStatus({ t }: { t: Tenant }) {
  if (t.status === 'suspended') return <Pill tone="r">Suspended</Pill>;
  if (t.status === 'trial') return <Pill tone="a">Trial · {daysLeft(t.trial_ends_at)} days left</Pill>;
  if (t.status === 'closed') return <Pill tone="n">Closed</Pill>;
  return <Pill tone="g">Active</Pill>;
}

const plural = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** Who is cut off right now: seats in use and agents online, from the tenant's live usage. */
function ImpactWarning({ t }: { t: Tenant }) {
  const u = t.usage;
  const known = u?.seatsUsed != null && u?.agentsOnline != null;
  return (
    <div role="note" style={{ border: '1px solid var(--red)', borderRadius: 10, padding: '10px 12px', fontSize: 13, lineHeight: 1.45 }}>
      <b style={{ color: 'var(--red)' }}>This affects everyone at {t.name}.</b>{' '}
      {known
        ? <>{plural(u!.seatsUsed!, 'person has', 'people have')} access{t.seat_limit != null ? ` (of ${t.seat_limit} seats)` : ''} and {plural(u!.agentsOnline!, 'desktop agent is', 'desktop agents are')} online right now.</>
        : <>Seat and agent counts couldn’t be read right now, so check the tenant page first.</>}
    </div>
  );
}

function ConfirmName({ id, name }: { id: string; name: string }) {
  return (
    <div className="fld">
      <label htmlFor={id}>Type <b>{name}</b> to confirm</label>
      <input id={id} className="in" name="confirm" autoComplete="off" spellCheck={false} />
    </div>
  );
}

/**
 * Suspend, Resume and Close for one tenant, shared by the Tenants list (row menu)
 * and the tenant page. Suspend and Close need the company's exact name typed;
 * the API checks it again. `after` reloads the caller's data.
 */
export function useTenantActions(after: () => void) {
  const { modal, toast } = useUI();
  const url = (t: Tenant) => `/api/platform/tenants/${t.id}`;

  const suspend = (t: Tenant) => modal({
    title: `Suspend ${t.name}?`,
    body: (
      <>
        <ImpactWarning t={t} />
        <p className="sub" style={{ margin: 0 }}>Nobody in {t.name} can sign in or use HourKeepr, and their desktop apps pause capture within about a minute. Their data is kept. Resume the tenant to undo this.</p>
        <div className="fld"><label htmlFor="ts-r">Reason (shown in the platform audit)</label><input id="ts-r" className="in" name="reason" placeholder="e.g. Unpaid since October" /></div>
        <ConfirmName id="ts-c" name={t.name} />
      </>
    ),
    ok: 'Suspend', danger: true,
    onOk: async (v) => {
      if (!String(v.reason || '').trim()) { toast('Add a reason', 'warn'); return false; }
      if (String(v.confirm || '').trim() !== t.name) { toast('The name doesn’t match', 'warn'); return false; }
      try { await pfetch(url(t), { method: 'PATCH', json: { action: 'suspend', reason: v.reason, confirm: v.confirm } }); toast(`${t.name} is suspended`); }
      catch (e: any) { toast(e.message, 'warn'); return false; }
      after();
    },
  });

  const resume = async (t: Tenant) => {
    try { await pfetch(url(t), { method: 'PATCH', json: { action: 'resume' } }); toast(`${t.name} is active again`); }
    catch (e: any) { toast(e.message, 'warn'); }
    after();
  };

  const close = (t: Tenant, onClosed?: () => void) => modal({
    title: `Close ${t.name}?`,
    body: (
      <>
        <ImpactWarning t={t} />
        <p className="sub" style={{ margin: 0 }}>Everyone in {t.name} loses access and their desktop apps stop. The tenant leaves the list. Its data is kept for platform engineering, so a mistake can still be undone.</p>
        <ConfirmName id="tc-c" name={t.name} />
      </>
    ),
    ok: 'Close tenant', danger: true,
    onOk: async (v) => {
      if (String(v.confirm || '').trim() !== t.name) { toast('The name doesn’t match', 'warn'); return false; }
      try { await pfetch(url(t), { method: 'DELETE', json: { confirm: v.confirm } }); toast(`${t.name} is closed`); }
      catch (e: any) { toast(e.message, 'warn'); return false; }
      if (onClosed) setTimeout(onClosed, 0); else after();
    },
  });

  return { suspend, resume, close };
}

export type RowMenuItem = { label: string; onSelect: () => void; danger?: boolean };

/** A "⋯" button that opens a short list of actions for one table row. */
export function RowMenu({ label, items }: { label: string; items: RowMenuItem[] }) {
  // Fixed position from the button, so the table's scroll box doesn't clip it.
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null);
  const open = pos !== null;
  const setOpen = (o: boolean) => {
    const r = o ? btn.current?.getBoundingClientRect() : null;
    setPos(r ? { top: r.bottom + 4, right: Math.max(8, window.innerWidth - r.right) } : null);
  };
  const wrap = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    wrap.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    const shut = () => setPos(null);
    window.addEventListener('resize', shut);
    window.addEventListener('scroll', shut, true);
    const onDown = (e: MouseEvent) => { if (!wrap.current?.contains(e.target as Node)) setPos(null); };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); btn.current?.focus(); return; }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      const all = Array.from(wrap.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') || []);
      if (!all.length) return;
      e.preventDefault();
      const i = all.indexOf(document.activeElement as HTMLButtonElement);
      all[(i + (e.key === 'ArrowDown' ? 1 : all.length - 1)) % all.length].focus();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', shut); window.removeEventListener('scroll', shut, true);
    };
  }, [open]);

  if (!items.length) return null;
  return (
    <div ref={wrap} style={{ position: 'relative', display: 'inline-block' }}>
      <button ref={btn} type="button" className="btn sm gh" aria-haspopup="menu" aria-expanded={open} aria-label={label}
        onClick={() => setOpen(!open)} style={{ fontSize: 16, letterSpacing: 1 }}>⋯</button>
      {pos && (
        <div role="menu" aria-label={label} className="rowmenu" style={{ top: pos.top, right: pos.right }}>
          {items.map((it) => (
            <button key={it.label} type="button" role="menuitem" className={it.danger ? 'd' : undefined}
              onClick={() => { setOpen(false); it.onSelect(); }}>{it.label}</button>
          ))}
        </div>
      )}
    </div>
  );
}
