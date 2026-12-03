import { NextRequest } from 'next/server';
import { err, ok } from '@/lib/api';
import { queryRows, wsId } from '@/lib/db';
import { isMissingSchema } from '@/lib/access';
import { createExportAccessLog } from '@/lib/export-access';
import { buildPersonDataExport } from '@/lib/data-export';
import { COMPLIANCE_MIGRATION_NEEDED, loadHeldIds } from '@/lib/compliance';
import { EMPTY_ERASURE, addCounts, erasePersonData, erasurePlan, type ErasureCounts } from '@/lib/retention';
import { complianceUser, historyEntry, messageEmployee } from '../_lib';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// Employee data requests (kinds data_export and data_erasure). Only decided
// here (Privacy & compliance → Change); /api/requests refuses them.
//   GET ?id=            what approving that erasure would delete now (counts, read-only)
//   POST { id, action: 'export' }    the person's data (same builder as "Download my data");
//                                    marks a pending export request approved. Logged in the audit log.
//   POST { id, action: 'approve' }   erasure: blocked while the person is on legal hold. Deletes their
//                                    monitoring data in batches for ~40 s; when `done` is false call
//   POST { id, action: 'continue' }  until it is. Progress and counts are kept in the request's history
//                                    and decision note.
//   POST { id, action: 'deny', note }

const ERASE_BUDGET_MS = 40_000;

class Refused extends Error { constructor(msg: string, public status = 400) { super(msg); } }

async function loadRequest(id: string) {
  const [r] = await queryRows(
    `SELECT r.id::text, r.employee_id::text, r.kind, r.status, r.history, COALESCE(p.full_name, p.email) AS name, p.email
       FROM employee_requests r JOIN public.profiles p ON p.id = r.employee_id
      WHERE r.id::text = $1 AND r.workspace_id = $2 AND r.kind IN ('data_export', 'data_erasure')`,
    [id, wsId()],
  );
  if (!r) throw new Refused('Request not found', 404);
  return r;
}

/** Cumulative counts and whether the erasure finished, from the request's history. */
function erasureProgress(history: unknown): { started: boolean; done: boolean; counts: ErasureCounts } {
  const list = Array.isArray(history) ? history : [];
  const last = [...list].reverse().find((h: any) => h && typeof h === 'object' && h.erasure);
  return last ? { started: true, done: !!last.erasure.done, counts: addCounts(EMPTY_ERASURE, last.erasure.counts || {}) } : { started: false, done: false, counts: { ...EMPTY_ERASURE } };
}

const n = (v: number) => v.toLocaleString('en-US');
function erasureSummary(c: ErasureCounts, done: boolean) {
  const parts = [
    `${n(c.screenshots)} screenshots (${n(c.screenshotFiles)} stored files)`, `${n(c.timelineEvents)} timeline events`,
    `${n(c.inputWindows)} input-statistics windows`, `${n(c.aiToolUsage)} AI-tool day totals`, `${n(c.integrityFlags)} integrity flags`,
    `${n(c.recordings)} recording records`,
  ];
  return `${done ? 'Erased' : 'Erasing (in progress)'}: ${parts.join(', ')}.`;
}

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await complianceUser(req, 'r');
  if ('status' in user) return user;
  try {
    const r = await loadRequest(String(req.nextUrl.searchParams.get('id') || ''));
    if (r.kind !== 'data_erasure') return err('Only erasure requests have a plan', 400);
    const held = (await loadHeldIds(wsId())).includes(r.employee_id);
    return ok({ held, plan: await erasurePlan(wsId(), r.employee_id) });
  } catch (e: any) {
    if (e instanceof Refused) return err(e.message, e.status);
    if (isMissingSchema(e)) return err(COMPLIANCE_MIGRATION_NEEDED, 503);
    console.error('GET /api/compliance/requests error:', e?.message || e);
    return err('Couldn’t count the person’s data', 500);
  }
});

async function runErasure(r: any, user: any, counts: ErasureCounts) {
  const pass = await erasePersonData(wsId(), r.employee_id, ERASE_BUDGET_MS);
  const total = addCounts(counts, pass.counts);
  const summary = erasureSummary(total, pass.done);
  const what = pass.done ? `Erasure finished. ${summary}` : pass.error ? `Erasure stopped: ${pass.error}` : 'Erasure batch done; more to delete';
  await queryRows(
    `UPDATE employee_requests SET decision_note = $2, history = history || $3::jsonb WHERE id = $1 AND workspace_id = $4`,
    [r.id, summary, historyEntry(what, { erasure: { done: pass.done, counts: total } }), wsId()],
  );
  if (pass.error) throw new Error(pass.error);
  if (pass.done) {
    await messageEmployee(r.employee_id, user, 'Your monitoring data was deleted',
      'Your screenshots, activity timeline, input statistics, AI-tool time, integrity flags and recording records were deleted. Your profile, attendance, timesheets and requests are kept as legal records.',
      { request_id: r.id });
  }
  return { done: pass.done, counts: total, summary };
}

export const POST = tenantRoute(async function POST(req: NextRequest) {
  const user = await complianceUser(req, 'u');
  if ('status' in user) return user;
  const body = await req.json().catch(() => ({}));
  const action = String(body?.action || '');
  const note = String(body?.note ?? '').trim().slice(0, 500);
  try {
    const r = await loadRequest(String(body?.id ?? ''));
    if (r.employee_id === user.sub && action !== 'continue') throw new Refused('You can’t decide your own request', 403);

    if (action === 'export') {
      if (r.kind !== 'data_export') throw new Refused('This isn’t an export request');
      if (r.status !== 'pending' && r.status !== 'approved') throw new Refused('This request was closed', 409);
      const data = await buildPersonDataExport(r.employee_id);
      await createExportAccessLog({
        actorUserId: user.sub, actorName: user.name || null, actorEmail: null,
        exportType: 'data_request_export', target: `${r.name} <${r.email}>`,
        details: { requestId: r.id, employeeId: r.employee_id, screenshots: data.screenshots.length, shifts: data.attendance.length },
      }).catch(() => {});
      if (r.status === 'pending') {
        const claimed = await queryRows(
          `UPDATE employee_requests SET status = 'approved', decided_by = $2, decided_at = NOW(), decision_note = $3, history = history || $4::jsonb
            WHERE id = $1 AND status = 'pending' AND workspace_id = $5 RETURNING id`,
          [r.id, user.sub, note || 'Export prepared', historyEntry(`Export prepared by ${user.name || 'an admin'}`), wsId()],
        );
        if (claimed.length) {
          await messageEmployee(r.employee_id, user, 'Your data export is ready',
            `${user.name || 'Your admin'} prepared a copy of your data and will send it to you. You can also download it any time from Privacy & data.`,
            { request_id: r.id });
        }
      }
      return ok({ ok: true, data, name: r.name });
    }

    if (action === 'deny') {
      if (r.status !== 'pending') throw new Refused('Someone already decided this request', 409);
      if (!note) throw new Refused('Say why the request is denied');
      const claimed = await queryRows(
        `UPDATE employee_requests SET status = 'denied', decided_by = $2, decided_at = NOW(), decision_note = $3, history = history || $4::jsonb
          WHERE id = $1 AND status = 'pending' AND workspace_id = $5 RETURNING id`,
        [r.id, user.sub, note, historyEntry(`Denied by ${user.name || 'an admin'}`), wsId()],
      );
      if (!claimed.length) throw new Refused('Someone already decided this request', 409);
      await messageEmployee(r.employee_id, user,
        r.kind === 'data_export' ? 'Your data export request was not approved' : 'Your data deletion request was not approved',
        `${user.name || 'Your admin'}: ${note}`, { request_id: r.id });
      return ok({ ok: true });
    }

    if (action === 'approve' || action === 'continue') {
      if (r.kind !== 'data_erasure') throw new Refused('Prepare the export instead');
      const progress = erasureProgress(r.history);
      if (action === 'approve' && r.status !== 'pending') throw new Refused('Someone already decided this request', 409);
      if (action === 'continue' && (r.status !== 'approved' || !progress.started || progress.done)) throw new Refused('There’s no erasure in progress for this request', 409);
      if ((await loadHeldIds(wsId())).includes(r.employee_id)) {
        throw new Refused(`${r.name} is on legal hold. Release the hold before erasing their data.`, 409);
      }
      if (action === 'approve') {
        const claimed = await queryRows(
          `UPDATE employee_requests SET status = 'approved', decided_by = $2, decided_at = NOW(), decision_note = 'Erasing (in progress)', history = history || $3::jsonb
            WHERE id = $1 AND status = 'pending' AND workspace_id = $4 RETURNING id`,
          [r.id, user.sub, historyEntry(`Approved by ${user.name || 'an admin'}; erasing monitoring data`, { erasure: { done: false, counts: EMPTY_ERASURE } }), wsId()],
        );
        if (!claimed.length) throw new Refused('Someone already decided this request', 409);
      }
      const out = await runErasure(r, user, progress.counts);
      return ok({ ok: true, ...out });
    }

    throw new Refused('Unknown action');
  } catch (e: any) {
    if (e instanceof Refused) return err(e.message, e.status);
    if (isMissingSchema(e)) return err(COMPLIANCE_MIGRATION_NEEDED, 503);
    console.error('POST /api/compliance/requests error:', e?.message || e);
    return err(action === 'approve' || action === 'continue'
      ? 'The erasure stopped before it finished (nothing was lost). Try “Continue erasure” again.'
      : 'Couldn’t save the decision', 500);
  }
});
