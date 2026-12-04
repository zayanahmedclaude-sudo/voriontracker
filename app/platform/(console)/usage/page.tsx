'use client';

// Usage & cost: what each company uses (screenshots, R2 storage, live view,
// API traffic) and what that costs to run. Counters come from
// workspace_usage_daily (lib/usage-meter.ts); unreported sizes are estimates.

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Card, Empty, Icon, Kpis, Note, PageHead, Seg, Who, downloadText, toCsv } from '@/components/ui';
import { pfetch } from '@/lib/platform/client';
import type { UsageReport, WorkspaceUsageRow } from '@/lib/platform/usage';

const PERIODS = { 'Last 30 days': '30d', 'This month': 'month', 'Last month': 'last_month' } as const;
type PeriodLabel = keyof typeof PERIODS;

const fmtBytes = (b: number) => {
  if (b >= 1e12) return `${(b / 1e12).toFixed(2)} TB`;
  if (b >= 1e9) return `${(b / 1e9).toFixed(1)} GB`;
  if (b >= 1e6) return `${(b / 1e6).toFixed(0)} MB`;
  if (b >= 1e3) return `${(b / 1e3).toFixed(0)} KB`;
  return `${b} B`;
};
const usd = (n: number | null) => (n == null ? '—' : `$${n.toFixed(2)}`);
const int = (n: number) => n.toLocaleString();

export default function UsagePage() {
  const [label, setLabel] = useState<PeriodLabel>('Last 30 days');
  const [data, setData] = useState<UsageReport | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    setData(null); setError('');
    pfetch<UsageReport>(`/api/platform/usage?period=${PERIODS[label]}`).then(setData).catch((e) => setError(e.message));
  }, [label]);

  const head = (
    <PageHead sub="What each company uses and what it costs to run" title="Usage & cost"
      right={(
        <>
          <Seg label="Period" options={Object.keys(PERIODS) as PeriodLabel[]} value={label} onChange={setLabel} />
          {data && data.rows.length > 0 && <button type="button" className="btn" onClick={() => exportCsv(data)}><Icon name="download" size={14} />Export</button>}
        </>
      )} />
  );

  if (error) return <>{head}<Card pad><span role="alert">{error}</span></Card></>;
  if (!data) return <>{head}<Empty>Loading…</Empty></>;
  if (data.migrationNeeded) return <>{head}<Card pad>Usage metering isn’t set up on this database yet. Run <span className="mono">migrations/20261229_workspace_usage_daily.sql</span>, then <span className="mono">node scripts/backfill-workspace-usage.cjs</span>.</Card></>;

  const t = data.totals;
  const a = data.assumptions;
  return (
    <>
      {head}
      <Kpis items={[
        { label: 'Running cost', value: usd(t.cost.total), delta: `${usd(t.cost.perSeat)} per monitored person` },
        { label: 'Screenshots', value: int(t.screenshots), delta: `${fmtBytes(t.uploadedBytes)} uploaded to R2` },
        { label: 'Stored in R2', value: fmtBytes(t.storedBytes), delta: `${int(t.storedObjects)} files` },
        { label: 'Server traffic', value: fmtBytes(t.serverBytes), delta: `live view ${fmtBytes(t.liveBytes)} · API ${fmtBytes(t.apiBytes)}` },
      ]} />
      <Card title="By company">
        {data.rows.length === 0 ? <Empty>No companies yet.</Empty> : (
          <div className="scroll">
            <table className="stack">
              <thead>
                <tr>
                  <th>Company</th><th>People</th><th>Screenshots</th><th>Uploaded</th><th>Stored</th>
                  <th>Live view</th><th>API</th><th>Cost</th><th>Per person</th><th><span className="sr">Open</span></th>
                </tr>
              </thead>
              <tbody>
                {data.rows.map((r) => <Row key={r.id} r={r} />)}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      <Card pad>
        <div className="list">
          <div className="li"><b style={{ fontWeight: 500, flex: 1 }}>Cost split</b><span className="sub">R2 uploads {usd(t.cost.r2Writes)} · R2 storage {usd(t.cost.r2Storage)} · server {usd(t.cost.server)}</span></div>
          <div className="li"><b style={{ fontWeight: 500, flex: 1 }}>Prices</b><span className="sub">R2 ${a.r2WriteUsdPerMillion}/million uploads, ${a.r2StorageUsdPerGbMonth}/GB-month · server ${a.vpsMonthlyUsd}/month, shared by people monitored</span></div>
          <div className="li"><b style={{ fontWeight: 500, flex: 1 }}>Estimates</b><span className="sub">Sizes agents didn’t report: {Math.round(a.avgScreenshotBytes / 1024)} KB per screenshot + {Math.round(a.avgThumbnailBytes / 1024)} KB per thumbnail · live view {(a.liveStreamBitsPerSecond / 1e6).toFixed(1)} Mbps in and out</span></div>
        </div>
      </Card>
      <Note>
        List prices, before R2’s free monthly allowance (10 GB, 1 million uploads), which applies once to the whole account.
        {data.meteringSince ? ` API traffic is counted from ${data.meteringSince}.` : ' API traffic is counted from when this version was deployed.'}
      </Note>
    </>
  );
}

function Row({ r }: { r: WorkspaceUsageRow }) {
  return (
    <tr>
      <td><Who name={r.name} detail={`${r.plan || 'No plan'} · ${r.status}`} /></td>
      <td className="mono">{r.monitored}<span className="sub"> / {r.seats}</span><div className="sub">{int(r.trackedHours)} h tracked</div></td>
      <td className="mono">{int(r.screenshots)}</td>
      <td className="mono">{fmtBytes(r.uploadedBytes)}<div className="sub">{r.uploadedMeasuredShare >= 0.95 ? 'measured' : r.uploadedMeasuredShare > 0 ? `${Math.round(r.uploadedMeasuredShare * 100)}% measured` : 'estimated'}</div></td>
      <td className="mono">{fmtBytes(r.storedBytes)}</td>
      <td className="mono">{int(r.liveMinutes)} min<div className="sub">{fmtBytes(r.liveBytes)}</div></td>
      <td className="mono">{int(r.apiRequests)}<div className="sub">{fmtBytes(r.apiBytes)}</div></td>
      <td className="mono">{usd(r.cost.total)}</td>
      <td className="mono">{usd(r.cost.perSeat)}</td>
      <td style={{ textAlign: 'right' }}><Link className="btn sm" href={`/platform/tenants/${r.id}`}>Open</Link></td>
    </tr>
  );
}

function exportCsv(d: UsageReport) {
  downloadText(`usage-${d.period}-${d.to.slice(0, 10)}.csv`, toCsv([
    ['Company', 'Status', 'Plan', 'Seats', 'People monitored', 'Hours tracked', 'Screenshots', 'Thumbnails', 'R2 uploads', 'Uploaded bytes', 'Share measured',
      'Stored bytes', 'Stored files', 'Live sessions', 'Live minutes', 'Live bytes', 'API requests', 'API bytes', 'Server bytes',
      'Cost R2 uploads USD', 'Cost R2 storage USD', 'Cost server USD', 'Cost total USD', 'Cost per person USD'],
    ...d.rows.map((r) => [r.name, r.status, r.plan || '', r.seats, r.monitored, r.trackedHours, r.screenshots, r.thumbnails, r.r2Writes, r.uploadedBytes, r.uploadedMeasuredShare,
      r.storedBytes, r.storedObjects, r.liveSessions, r.liveMinutes, r.liveBytes, r.apiRequests, r.apiBytes, r.serverBytes,
      r.cost.r2Writes, r.cost.r2Storage, r.cost.server, r.cost.total, r.cost.perSeat ?? '']),
  ]));
}
