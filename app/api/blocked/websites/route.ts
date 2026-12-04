import { NextRequest } from 'next/server';
import { cachedOk, requireAuth, ok, err } from '@/lib/api';
import { createBlockedWebsite, deleteBlockedWebsite, listBlockedWebsites, updateBlockedWebsite } from '@/lib/security';
import { canManageSecurity, canViewSecurity, normalizeRole } from '@/lib/roles';
import { notifyPolicyChanged } from '@/lib/policy-notify';
import { tenantRoute } from '@/lib/tenant-context';

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (req.headers.get('x-vorion-agent-id')) return err('agent_policy_endpoint_retired', 426);

  try {
    const role = normalizeRole(user.role);
    if (!canViewSecurity(role)) return err('Forbidden', 403);
    const sites = await listBlockedWebsites(true);
    return cachedOk(sites, 300);
  } catch (e: any) {
    console.error('GET /api/blocked/websites error:', e?.message || e);
    return err('Internal server error', 500);
  }
});

export const POST = tenantRoute(async function POST(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!canManageSecurity(normalizeRole(user.role))) return err('Forbidden', 403);

  try {
    const body = await req.json();
    const site = await createBlockedWebsite({
      domain: String(body?.domain || '').trim(),
      reason: body?.reason ? String(body.reason) : null,
      enabled: body?.enabled !== undefined ? Boolean(body.enabled) : true,
      scopeType: body?.scopeType,
      departmentId: body?.departmentId || null,
      employeeEmail: body?.employeeEmail || null,
    });
    await notifyPolicyChanged();
    return ok(site, 201);
  } catch (e: any) {
    console.error('POST /api/blocked/websites error:', e?.message || e);
    if (e?.code === 'invalid_domain') return err(e.message, 400);
    if (e?.code === '23505') return err('This website is already blocked for the selected scope', 409);
    return err(e?.message || 'Internal server error', 500);
  }
});

export const PUT = tenantRoute(async function PUT(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!canManageSecurity(normalizeRole(user.role))) return err('Forbidden', 403);

  try {
    const body = await req.json();
    const site = await updateBlockedWebsite(String(body?.id || ''), {
      domain: body?.domain !== undefined ? String(body.domain).trim() : undefined,
      reason: body?.reason !== undefined ? (body.reason ? String(body.reason) : null) : undefined,
      enabled: body?.enabled !== undefined ? Boolean(body.enabled) : undefined,
      scopeType: body?.scopeType !== undefined ? body.scopeType : undefined,
      departmentId: body?.departmentId !== undefined ? body.departmentId || null : undefined,
      employeeEmail: body?.employeeEmail !== undefined ? body.employeeEmail || null : undefined,
    });
    if (!site) return err('Website not found', 404);
    await notifyPolicyChanged();
    return ok(site);
  } catch (e: any) {
    console.error('PUT /api/blocked/websites error:', e?.message || e);
    if (e?.code === 'invalid_domain') return err(e.message, 400);
    if (e?.code === '23505') return err('This website is already blocked for the selected scope', 409);
    return err(e?.message || 'Internal server error', 500);
  }
});

export const DELETE = tenantRoute(async function DELETE(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!canManageSecurity(normalizeRole(user.role))) return err('Forbidden', 403);

  try {
    const { searchParams } = new URL(req.url);
    const id = searchParams.get('id');
    if (!id) return err('id is required', 400);
    const deleted = await deleteBlockedWebsite(id);
    if (!deleted) return err('Website not found', 404);
    await notifyPolicyChanged();
    return ok({ success: true });
  } catch (e: any) {
    console.error('DELETE /api/blocked/websites error:', e?.message || e);
    return err(e?.message || 'Internal server error', 500);
  }
});
