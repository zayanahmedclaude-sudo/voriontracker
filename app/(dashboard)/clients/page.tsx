'use client';

// Clients (prototype pClients): client accounts with their working hours and
// time zone, assigned staff ("Follow client hours"), portal users, a billable
// rate per client, hours from tracked time or Projects, and invoices.
// Rates are stored on the client only; there is no pay rate (payroll was removed),
// so the prototype's Pay and Margin boxes show hours and amount instead.

import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore } from '@/store/auth';
import { Icon, Kpis, PageHead, Pill, hm, downloadText, toCsv, initials, useUI } from '@/components/ui';
import { MigrationNote } from '@/components/portal';
import { useAccess } from '@/lib/useAccess';
import { fmtDay, weekStartOf, type LocalePrefs } from '@/lib/format';
import { allZones, DAY_SHORT } from '@/lib/working-hours';
import { addDaysIso as addDaysTo, daysText, hoursText, money } from '@/lib/client-format';

type Hours = { timeZone: string; start: string; end: string; workDays: number[]; since?: string };
type Client = {
  id: string; name: string; status: 'active' | 'paused' | 'archived';
  contacts: Array<{ name: string; email: string; phone: string }>;
  timeZone: string; billRate: number; currency: string; billBasis: 'tracked' | 'projects';
  portalEnabled: boolean; shareScreenshots: boolean; notes: string | null;
  hours: Hours;
  members: Array<{ id: string; name: string; follow: boolean; followFrom: string | null }>;
  users: Array<{ id: string; name: string; email: string }>;
  projects: Array<{ id: string; name: string }>;
  trackedMin: number; projectMin: number; billableMin: number; amount: number;
  projectTime: Array<{ id: string; name: string; min: number }>;
  peopleTime: Array<{ id: string; min: number }>;
};
type Invoice = {
  id: string; number: string; client_id: string; client_name: string; period_start: string; period_end: string;
  minutes: number; rate: number; amount: number; currency: string; basis: string; status: 'issued' | 'void'; created_at: string;
};
type Data = {
  migrated: boolean; start: string; end: string; today: string; can: { c: boolean; u: boolean; d: boolean };
  clients: Client[]; invoices: Invoice[];
  people: Array<{ id: string; name: string; department: string | null }>;
  clientUsers: Array<{ id: string; name: string; email: string }>;
};

const PERIODS = ['This week', 'Last week', 'Last 30 days'] as const;
type Period = typeof PERIODS[number];
const DEFAULT_HOURS: Hours = { timeZone: 'America/New_York', start: '09:00', end: '17:00', workDays: [1, 2, 3, 4, 5] };
const STATUS_TONE = { active: 'g', paused: 'a', archived: 'n' } as const;


function HoursFields({ h, idp }: { h: Hours; idp: string }) {
  return (
    <>
      <div className="fld"><label htmlFor={`${idp}-tz`}>Client time zone</label>
        <select id={`${idp}-tz`} className="in" name="timeZone" defaultValue={h.timeZone}>
          {allZones().map((z) => <option key={z} value={z}>{z.replace(/_/g, ' ')}</option>)}
        </select></div>
      <div className="grid" style={{ gridTemplateColumns: '1fr 1fr', gap: 10 }}>
        <div className="fld"><label htmlFor={`${idp}-s`}>Hours start</label><input id={`${idp}-s`} className="in" type="time" name="start" defaultValue={h.start} /></div>
        <div className="fld"><label htmlFor={`${idp}-e`}>Hours end</label><input id={`${idp}-e`} className="in" type="time" name="end" defaultValue={h.end} /></div>
      </div>
      <div className="fld"><span className="note">Working days (client time)</span>
        <div className="row" style={{ gap: 10 }}>
          {[1, 2, 3, 4, 5, 6, 0].map((d) => (
            <label key={d} className="row" style={{ gap: 4, fontSize: 13 }}><input type="checkbox" name={`wd_${d}`} defaultChecked={h.workDays.includes(d)} />{DAY_SHORT[d]}</label>
          ))}
        </div></div>
    </>
  );
}

const hoursFrom = (v: Record<string, string | boolean>) => ({
  timeZone: String(v.timeZone || ''), start: String(v.start || ''), end: String(v.end || ''),
  workDays: [0, 1, 2, 3, 4, 5, 6].filter((d) => v[`wd_${d}`]),
});

export default function ClientsPage() {
  const { token } = useAuthStore();
  const { access, can } = useAccess();
  const { modal, toast } = useUI();
  const prefs: LocalePrefs = { dateFormat: access?.settings.dateFormat, clock24h: access?.settings.clock24h, weekStart: access?.settings.weekStart };
  const [period, setPeriod] = useState<Period>('This week');
  const [today, setToday] = useState<string | null>(null);
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState('');

  const range = useCallback((p: Period, t: string) => {
    const ws = weekStartOf(t, access?.settings.weekStart ?? 1);
    if (p === 'Last week') return [addDaysTo(ws, -7), addDaysTo(ws, -1)];
    if (p === 'Last 30 days') return [addDaysTo(t, -29), t];
    return [ws, t];
  }, [access?.settings.weekStart]);

  const load = useCallback(async () => {
    if (!token) return;
    try {
      const q = today ? (() => { const [s, e] = range(period, today); return `?start=${s}&end=${e}`; })() : '';
      const d = await apiFetch<Data>(`/api/clients${q}`, { token, expect: 'json' });
      setData(d);
      if (!today) setToday(d.today);
      setError('');
    } catch (e: any) { setError(e?.message || 'Couldn’t load clients'); }
  }, [token, period, today, range]);
  useEffect(() => { void load(); }, [load]);

  const send = async (path: string, method: 'POST' | 'PATCH' | 'DELETE', body: object, done: string) => {
    try {
      const r = await apiFetch<any>(path, { token: token || undefined, method, expect: 'json', body: JSON.stringify(body) });
      toast(done.replace('{number}', r?.number || ''));
      await load();
      return true;
    } catch (e: any) { toast(e?.message || 'Couldn’t save', 'warn'); return false; }
  };

  const newClient = () => modal({
    title: 'New client account',
    body: (
      <>
        <div className="fld"><label htmlFor="cl-n">Client name</label><input id="cl-n" className="in" name="name" /></div>
        <div className="grid" style={{ gridTemplateColumns: '1fr 1fr', gap: 10 }}>
          <div className="fld"><label htmlFor="cl-b">Bill rate (per hour)</label><input id="cl-b" className="in" type="number" step="0.5" min="0" name="rate" defaultValue="11" /></div>
          <div className="fld"><label htmlFor="cl-c">Currency</label><input id="cl-c" className="in mono" name="currency" defaultValue="USD" maxLength={3} /></div>
        </div>
        <HoursFields h={DEFAULT_HOURS} idp="cl" />
        <div className="grid" style={{ gridTemplateColumns: '1fr 1fr', gap: 10 }}>
          <div className="fld"><label htmlFor="cl-cn">Contact name</label><input id="cl-cn" className="in" name="contactName" /></div>
          <div className="fld"><label htmlFor="cl-ce">Contact email</label><input id="cl-ce" className="in" type="email" name="contactEmail" /></div>
        </div>
      </>
    ),
    ok: 'Create client',
    onOk: async (v) => {
      if (!v.name) { toast('Name the client', 'warn'); return false; }
      return (await send('/api/clients', 'POST', {
        name: v.name, rate: v.rate, currency: String(v.currency || '').toUpperCase(), hours: hoursFrom(v),
        contacts: [{ name: v.contactName, email: v.contactEmail, phone: '' }],
      }, `Client created: ${v.name}`)) ? undefined : false;
    },
  });

  const editClient = (c: Client) => modal({
    title: `${c.name} · rates and rules`,
    body: (
      <>
        <div className="grid" style={{ gridTemplateColumns: '2fr 1fr', gap: 10 }}>
          <div className="fld"><label htmlFor="ec-n">Name</label><input id="ec-n" className="in" name="name" defaultValue={c.name} /></div>
          <div className="fld"><label htmlFor="ec-st">Status</label>
            <select id="ec-st" className="in" name="status" defaultValue={c.status}><option value="active">Active</option><option value="paused">Paused</option><option value="archived">Archived</option></select></div>
        </div>
        <div className="grid" style={{ gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
          <div className="fld"><label htmlFor="ec-b">Bill rate (per hour)</label><input id="ec-b" className="in" type="number" step="0.5" min="0" name="rate" defaultValue={c.billRate} /></div>
          <div className="fld"><label htmlFor="ec-c">Currency</label><input id="ec-c" className="in mono" name="currency" defaultValue={c.currency} maxLength={3} /></div>
          <div className="fld"><label htmlFor="ec-ba">Bill for</label>
            <select id="ec-ba" className="in" name="basis" defaultValue={c.billBasis}><option value="tracked">All tracked time</option><option value="projects">Project time only</option></select></div>
        </div>
        <HoursFields h={c.hours} idp="ec" />
        <span className="note">Changed hours apply from today in the client’s time zone. Past days keep the hours they had.</span>
        {[0, 1].map((i) => (
          <div key={i} className="grid" style={{ gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
            <div className="fld"><label htmlFor={`ec-cn${i}`}>Contact {i + 1}</label><input id={`ec-cn${i}`} className="in" name={`cn${i}`} defaultValue={c.contacts[i]?.name} /></div>
            <div className="fld"><label htmlFor={`ec-ce${i}`}>Email</label><input id={`ec-ce${i}`} className="in" type="email" name={`ce${i}`} defaultValue={c.contacts[i]?.email} /></div>
            <div className="fld"><label htmlFor={`ec-cp${i}`}>Phone</label><input id={`ec-cp${i}`} className="in" name={`cp${i}`} defaultValue={c.contacts[i]?.phone} /></div>
          </div>
        ))}
        <label className="row" style={{ gap: 8, fontSize: 13.5 }}><input type="checkbox" name="portal" defaultChecked={c.portalEnabled} /> Give the client a read-only portal</label>
        <label className="row" style={{ gap: 8, fontSize: 13.5 }}><input type="checkbox" name="shareScreenshots" defaultChecked={c.shareScreenshots} /> Share screenshots in the portal (only unflagged ones inside the client’s hours, and only if Roles &amp; access lets clients see screenshots)</label>
        <div className="fld"><label htmlFor="ec-no">Notes</label><input id="ec-no" className="in" name="notes" defaultValue={c.notes || ''} /></div>
      </>
    ),
    ok: 'Save',
    onOk: async (v) => {
      const hours = hoursFrom(v);
      const same = hours.timeZone === c.hours.timeZone && hours.start === c.hours.start && hours.end === c.hours.end && hours.workDays.join() === [...c.hours.workDays].sort().join();
      return (await send('/api/clients', 'PATCH', {
        id: c.id, name: v.name, status: v.status, rate: v.rate, currency: String(v.currency || '').toUpperCase(), basis: v.basis,
        ...(same ? {} : { hours }),
        contacts: [0, 1].map((i) => ({ name: v[`cn${i}`], email: v[`ce${i}`], phone: v[`cp${i}`] })),
        portal: !!v.portal, shareScreenshots: !!v.shareScreenshots, notes: v.notes,
      }, `Updated ${c.name} rules and rates`)) ? undefined : false;
    },
  });

  const editAgents = (c: Client) => modal({
    title: `Agents on ${c.name}`,
    body: (
      <>
        <span className="note">“Follow hours” makes the person’s shift the client’s hours ({hoursText(c.hours, prefs)}), unless they have their own shift. A person can follow one client.</span>
        <div style={{ maxHeight: 260, overflow: 'auto', display: 'grid', gap: 4 }}>
          {data?.people.map((p) => {
            const m = c.members.find((x) => x.id === p.id);
            return (
              <div key={p.id} className="row" style={{ gap: 8, fontSize: 13, flexWrap: 'nowrap' }}>
                <label className="row" style={{ gap: 6, flex: 1, flexWrap: 'nowrap' }}><input type="checkbox" name={`ag_${p.id}`} defaultChecked={!!m} />{p.name}{p.department ? <span className="note">· {p.department}</span> : null}</label>
                <label className="row note" style={{ gap: 4, flexWrap: 'nowrap' }}><input type="checkbox" name={`fl_${p.id}`} defaultChecked={!!m?.follow} />Follow hours</label>
              </div>
            );
          })}
          {!data?.people.length && <div className="empty">No tracked staff yet.</div>}
        </div>
        <div className="fld"><span className="note">Portal users (people with the Client role). Each can be linked to one client.</span>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4 }}>
            {data?.clientUsers.map((u) => <label key={u.id} className="row" style={{ gap: 6, fontSize: 13 }}><input type="checkbox" name={`cu_${u.id}`} defaultChecked={c.users.some((x) => x.id === u.id)} />{u.name}</label>)}
          </div>
          {!data?.clientUsers.length && <span className="note">No Client-role users yet. Add one in People with the Client role.</span>}
        </div>
      </>
    ),
    ok: 'Save agents',
    onOk: async (v) => {
      const members = Object.keys(v).filter((k) => k.startsWith('ag_') && v[k]).map((k) => ({ employeeId: k.slice(3), follow: !!v[`fl_${k.slice(3)}`] }));
      const users = Object.keys(v).filter((k) => k.startsWith('cu_') && v[k]).map((k) => k.slice(3));
      return (await send('/api/clients', 'PATCH', { id: c.id, members, users }, `${c.name} now has ${members.length} agent${members.length === 1 ? '' : 's'}`)) ? undefined : false;
    },
  });

  const createInvoice = (c: Client) => modal({
    title: `Invoice · ${c.name}`,
    body: (
      <>
        <div className="grid" style={{ gridTemplateColumns: '1fr 1fr', gap: 10 }}>
          <div className="fld"><label htmlFor="iv-s">From (shift date)</label><input id="iv-s" className="in" type="date" name="start" defaultValue={data?.start} max={data?.today} /></div>
          <div className="fld"><label htmlFor="iv-e">To</label><input id="iv-e" className="in" type="date" name="end" defaultValue={data?.end} max={data?.today} /></div>
        </div>
        <span className="note">
          {c.billBasis === 'projects' ? 'Bills time matched to this client’s projects' : 'Bills all tracked time of the assigned staff'} at {money(c.billRate, c.currency)}/h.
          {' '}For the period shown: {hm(c.billableMin)} = {money(c.amount, c.currency)}. The invoice keeps these numbers even if time changes later.
        </span>
      </>
    ),
    ok: 'Create invoice',
    onOk: async (v) => ((await send('/api/clients/invoices', 'POST', { clientId: c.id, start: v.start, end: v.end }, 'Invoice {number} created')) ? undefined : false),
  });

  const removeClient = (c: Client) => modal({
    title: `Delete ${c.name}?`,
    body: <p className="sub" style={{ margin: 0 }}>The account, its hours, staff links and portal access are removed. Tracked time isn’t changed. A client with invoices can only be archived.</p>,
    ok: 'Delete', danger: true,
    onOk: async () => ((await send('/api/clients', 'DELETE', { id: c.id }, 'Client deleted')) ? undefined : false),
  });

  const voidInvoice = (i: Invoice) => modal({
    title: `Void ${i.number}?`,
    body: <p className="sub" style={{ margin: 0 }}>The invoice stays on record marked as void.</p>,
    ok: 'Void', danger: true,
    onOk: async () => ((await send('/api/clients/invoices', 'PATCH', { id: i.id, status: 'void' }, `${i.number} voided`)) ? undefined : false),
  });

  const proofPack = async (i: Invoice) => {
    try {
      const { invoice: x } = await apiFetch<any>(`/api/portal/invoice?id=${i.id}`, { token: token || undefined, expect: 'json' });
      const l = x.lines || {};
      downloadText(`${x.number}-proof-pack.csv`, toCsv([
        ['Invoice', x.number], ['Client', x.client_name], ['Period', `${x.period_start} to ${x.period_end}`], ['Basis', x.basis === 'projects' ? 'Project time' : 'Tracked time'],
        ['Hours', (x.minutes / 60).toFixed(2)], ['Rate', x.rate], ['Amount', x.amount], ['Currency', x.currency], ['Status', x.status], [],
        ['Person', 'Hours'], ...(l.people || []).map((p: any) => [p.name, (p.minutes / 60).toFixed(2)]), [],
        ...(l.projects?.length ? [['Project', 'Hours'], ...l.projects.map((p: any) => [p.name, (p.minutes / 60).toFixed(2)]), []] : []),
        ...(l.days?.length ? [['Shift date', 'Hours'], ...l.days.map((d: any) => [d.date, (d.minutes / 60).toFixed(2)])] : []),
      ]));
    } catch (e: any) { toast(e?.message || 'Couldn’t load the invoice', 'warn'); }
  };

  const exportCsv = () => data && downloadText(`clients-${data.start}-to-${data.end}.csv`, toCsv([
    ['Client', 'Status', 'Time zone', 'Hours', 'Agents', 'Tracked hours', 'Project hours', 'Billable hours', 'Rate', 'Currency', 'Amount', 'Portal', 'Contacts'],
    ...data.clients.map((c) => [c.name, c.status, c.hours.timeZone, `${c.hours.start}-${c.hours.end} ${daysText(c.hours.workDays)}`, c.members.length,
      (c.trackedMin / 60).toFixed(2), (c.projectMin / 60).toFixed(2), (c.billableMin / 60).toFixed(2), c.billRate, c.currency, c.amount,
      c.portalEnabled ? 'on' : 'off', c.contacts.map((x) => [x.name, x.email].filter(Boolean).join(' ')).join('; ')]),
  ]));

  if (!data) return error ? <div className="card empty">{error}</div> : <div className="empty">Loading clients…</div>;
  const active = data.clients.filter((c) => c.status !== 'archived');
  const label = period === 'This week' ? 'week' : period === 'Last week' ? 'last week' : '30 days';
  const revenue = active.reduce((a, c) => a + c.amount, 0);
  const currencies = [...new Set(active.map((c) => c.currency))];
  return (
    <>
      <PageHead sub={`Accounts, rate cards, billing and per-client rules · ${fmtDay(data.start, prefs, { short: true })} – ${fmtDay(data.end, prefs, { short: true })}`} title="Clients"
        right={<>
          {PERIODS.map((p) => <button key={p} type="button" className={`btn sm${period === p ? ' p' : ''}`} onClick={() => setPeriod(p)}>{p}</button>)}
          <button type="button" className="btn" onClick={exportCsv}><Icon name="download" size={14} />Export</button>
          {data.can.c && data.migrated && <button type="button" className="btn p" onClick={newClient}><Icon name="plus" size={14} color="#0C0F14" />New client</button>}
        </>} />
      {!data.migrated && <MigrationNote file="migrations/20261208_clients.sql" />}
      <Kpis items={[
        { label: 'Clients', value: active.length },
        { label: `Billable hours · ${label}`, value: hm(active.reduce((a, c) => a + c.billableMin, 0)) },
        { label: `Revenue · ${label}`, value: currencies.length > 1 ? 'Mixed' : money(revenue, currencies[0] || 'USD') },
        { label: 'Agents assigned', value: new Set(active.flatMap((c) => c.members.map((m) => m.id))).size },
      ]} />
      {data.migrated && !data.clients.length && <div className="card empty">No clients yet. Create one, set its hours and time zone, then assign the staff who serve it.</div>}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(330px,1fr))', gap: 14 }}>
        {data.clients.map((c) => {
          const followers = c.members.filter((m) => m.follow).length;
          return (
            <article key={c.id} className="card pad" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <div><h2>{c.name}</h2><div className="note">{c.members.length} agent{c.members.length === 1 ? '' : 's'} · {hm(c.trackedMin)} tracked{c.projects.length ? ` · ${hm(c.projectMin)} on ${c.projects.length} project${c.projects.length === 1 ? '' : 's'}` : ''}</div></div>
                <Pill tone={STATUS_TONE[c.status]}>{c.status[0].toUpperCase() + c.status.slice(1)}</Pill>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3,1fr)', gap: 8 }}>
                {[['Bill', `${money(c.billRate, c.currency)}/h`], ['Billable', hm(c.billableMin)], ['Amount', money(c.amount, c.currency)]].map(([l, v]) => (
                  <div key={l} style={{ background: 'var(--bg)', borderRadius: 9, padding: '8px 10px' }}><div className="note">{l}</div><b className="mono">{v}</b></div>
                ))}
              </div>
              <div className="row" style={{ gap: 6 }}>
                <span className="pill n">{hoursText(c.hours, prefs)}</span>
                {followers > 0 && <span className="pill n">{followers} follow{followers === 1 ? 's' : ''} these hours</span>}
                <span className="pill n">{c.billBasis === 'projects' ? 'Bills project time' : 'Bills tracked time'}</span>
                <span className="pill n">{c.shareScreenshots ? 'Screenshots shared' : 'No screenshots'}</span>
                {c.portalEnabled && <span className="pill b">Client portal on{c.users.length ? ` · ${c.users.length} user${c.users.length === 1 ? '' : 's'}` : ''}</span>}
              </div>
              {c.contacts.length > 0 && <div className="note">{c.contacts.map((x) => [x.name, x.email, x.phone].filter(Boolean).join(' · ')).join('  |  ')}</div>}
              <div className="row" style={{ gap: 0, paddingLeft: 6 }}>
                {c.members.slice(0, 6).map((p) => (
                  <span key={p.id} className="av" style={{ width: 26, height: 26, fontSize: 10, border: '2px solid var(--s1)', marginLeft: -6 }} title={p.name}>{initials(p.name)}</span>
                ))}
                {c.members.length > 6 && <span className="note" style={{ marginLeft: 6 }}>+{c.members.length - 6}</span>}
              </div>
              <div className="row" style={{ borderTop: '1px solid var(--line-soft)', paddingTop: 12 }}>
                {data.can.u && <button type="button" className="btn sm" onClick={() => editClient(c)}>Rates and rules</button>}
                {data.can.u && <button type="button" className="btn sm" onClick={() => editAgents(c)}>Agents</button>}
                {data.can.c && <button type="button" className="btn sm p" onClick={() => createInvoice(c)}>Create invoice</button>}
                {c.portalEnabled && can('portal') && <a className="btn sm" href={`/portal?client=${c.id}`}><Icon name="eye" size={12} />Portal</a>}
                {data.can.d && <button type="button" className="btn sm gh" aria-label={`Delete ${c.name}`} onClick={() => removeClient(c)}><Icon name="trash" size={12} /></button>}
              </div>
            </article>
          );
        })}
      </div>
      <section className="card">
        <div className="hd"><h2>Client invoices</h2></div>
        <div className="list">
          {data.invoices.map((i) => (
            <div key={i.id} className="li">
              <span className="mono" style={{ flex: 1 }}>{i.number} · {i.client_name}</span>
              <span className="note">{fmtDay(i.period_start, prefs, { short: true })} – {fmtDay(i.period_end, prefs, { short: true })}</span>
              <span className="sub">{hm(i.minutes)} × {money(i.rate, i.currency)}</span>
              <b className="mono">{money(i.amount, i.currency)}</b>
              {i.status === 'void' && <Pill tone="n">Void</Pill>}
              <button type="button" className="btn sm" onClick={() => proofPack(i)}><Icon name="download" size={12} />Proof pack</button>
              <a className="btn sm" href={`/invoice/${i.id}`} target="_blank" rel="noreferrer"><Icon name="file" size={12} />Print / PDF</a>
              {data.can.d && i.status !== 'void' && <button type="button" className="btn sm gh" onClick={() => voidInvoice(i)}>Void</button>}
            </div>
          ))}
          {!data.invoices.length && <div className="empty">No client invoices yet. Create one from a client card.</div>}
        </div>
      </section>
    </>
  );
}
