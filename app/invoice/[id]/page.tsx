'use client';

// Printable client invoice (Clients → Print / PDF, and the client portal).
// Outside the app frame so it prints cleanly: shown in the Day theme, and the
// Print button hides itself while the browser's print dialog (Save as PDF) is open.
// Access is checked by /api/portal/invoice (staff with Clients → View, or a
// client-role user for their own account's invoices only).

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore } from '@/store/auth';
import { Icon, Mark } from '@/components/ui';
import { fmtDateTime, fmtDay } from '@/lib/format';
import { money } from '@/lib/client-format';

type Line = { name?: string; date?: string; minutes: number };
type Invoice = {
  id: string; number: string; client_name: string; contacts: Array<{ name: string; email: string; phone: string }> | null; time_zone: string;
  period_start: string; period_end: string; minutes: number; rate: number; amount: number; currency: string; basis: string;
  lines: { people?: Line[]; projects?: Line[]; days?: Line[]; timeZone?: string } | null; status: string; created_at: string; company_name: string | null;
};

const hours = (m: number) => (m / 60).toFixed(2);

export default function InvoicePage() {
  const { id } = useParams<{ id: string }>();
  const { token, hasHydrated } = useAuthStore();
  const [inv, setInv] = useState<Invoice | null>(null);
  const [error, setError] = useState('');
  const [printing, setPrinting] = useState(false);

  useEffect(() => {
    const root = document.documentElement;
    const before = root.dataset.theme;
    root.dataset.theme = 'light';
    return () => { if (before) root.dataset.theme = before; };
  }, []);

  useEffect(() => {
    if (!hasHydrated) return;
    if (!token) { setError('Sign in to see this invoice.'); return; }
    apiFetch<{ invoice: Invoice }>(`/api/portal/invoice?id=${encodeURIComponent(String(id))}`, { token, expect: 'json' })
      .then((r) => setInv(r.invoice))
      .catch((e) => setError(e?.message || 'Invoice not found'));
  }, [token, hasHydrated, id]);

  const print = () => {
    setPrinting(true);
    requestAnimationFrame(() => requestAnimationFrame(() => { window.print(); setPrinting(false); }));
  };

  if (error) return <main style={{ maxWidth: 820, margin: '8vh auto', padding: 16 }}><div className="card empty">{error}</div></main>;
  if (!inv) return <main style={{ maxWidth: 820, margin: '8vh auto', padding: 16 }}><div className="empty">Loading invoice…</div></main>;
  const l = inv.lines || {};
  const zone = l.timeZone || inv.time_zone;
  return (
    <main style={{ maxWidth: 820, margin: '0 auto', padding: '32px 16px', display: 'flex', flexDirection: 'column', gap: 18 }}>
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <div className="row" style={{ gap: 10 }}><Mark size={28} /><b style={{ fontSize: 18 }}>{inv.company_name || 'HourKeepr'}</b></div>
        {!printing && <button type="button" className="btn p" onClick={print}><Icon name="download" size={14} color="#0C0F14" />Print or save as PDF</button>}
      </div>
      <section className="card pad" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
          <div>
            <div className="sub">Invoice</div>
            <h1 style={{ margin: 0 }}>{inv.number}</h1>
            {inv.status === 'void' && <span className="pill r">Void</span>}
          </div>
          <div style={{ textAlign: 'right' }}>
            <div className="note">Issued {fmtDateTime(inv.created_at, zone, {}, { short: true })}</div>
            <div className="note">Period {fmtDay(inv.period_start, {}, { short: true })} – {fmtDay(inv.period_end, {}, { short: true })} (shift dates)</div>
          </div>
        </div>
        <div>
          <div className="note">Bill to</div>
          <b>{inv.client_name}</b>
          {(inv.contacts || []).map((c, i) => <div key={i} className="sub">{[c.name, c.email, c.phone].filter(Boolean).join(' · ')}</div>)}
        </div>
        <table>
          <thead><tr><th style={{ textAlign: 'left' }}>Description</th><th style={{ textAlign: 'right' }}>Hours</th><th style={{ textAlign: 'right' }}>Rate</th><th style={{ textAlign: 'right' }}>Amount</th></tr></thead>
          <tbody>
            <tr>
              <td>{inv.basis === 'projects' ? 'Staff time on your projects' : 'Staff time, tracked'}</td>
              <td className="mono" style={{ textAlign: 'right' }}>{hours(inv.minutes)}</td>
              <td className="mono" style={{ textAlign: 'right' }}>{money(inv.rate, inv.currency)}/h</td>
              <td className="mono" style={{ textAlign: 'right' }}>{money(inv.amount, inv.currency)}</td>
            </tr>
            <tr><td colSpan={3} style={{ textAlign: 'right' }}><b>Total ({inv.currency})</b></td><td className="mono" style={{ textAlign: 'right' }}><b>{money(inv.amount, inv.currency)}</b></td></tr>
          </tbody>
        </table>
        {[['By person', l.people], ['By project', l.projects], ['By day', l.days]].map(([title, rows]) => (rows as Line[] | undefined)?.length ? (
          <div key={title as string}>
            <div className="note" style={{ marginBottom: 6 }}>{title as string}</div>
            <table>
              <tbody>
                {(rows as Line[]).map((r, i) => (
                  <tr key={i}><td>{r.name || (r.date ? fmtDay(r.date, {}, { weekday: true, short: true }) : '')}</td><td className="mono" style={{ textAlign: 'right' }}>{hours(r.minutes)} h</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null)}
        <div className="note">Hours come from time tracked by the desktop app{inv.basis === 'projects' ? ', matched to the client’s projects' : ''}. Times are in {zone.replace(/_/g, ' ')}.</div>
      </section>
    </main>
  );
}
