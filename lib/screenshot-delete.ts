// Deletes one screenshot: its stored files, then the database row.
// Used by DELETE /api/screenshots and by approving an employee's deletion request.

import { getExistingColumns, queryRows, sql, wsId } from './db';
import { deleteR2Objects, getR2KeyFromUrl } from './r2';
import { emitSocketEvent } from './socket';

/** Returns the owner's id, or null when the screenshot doesn't exist. */
export async function deleteScreenshotById(id: string): Promise<{ employee_id: string } | null> {
  const columns = await getExistingColumns('screenshots', ['file_url', 'thumbnail_url']);
  const urlExpr = columns.has('file_url') && columns.has('thumbnail_url')
    ? 'COALESCE(file_url, thumbnail_url)'
    : columns.has('file_url') ? 'file_url' : 'NULL::text';
  const thumbExpr = columns.has('thumbnail_url') ? 'thumbnail_url' : 'NULL AS thumbnail_url';
  const rows = await queryRows(`SELECT id, employee_id, ${urlExpr} AS r2_url, ${thumbExpr} FROM screenshots WHERE id = $1 AND workspace_id = $2 LIMIT 1`, [id, wsId()]);
  const rec = rows?.[0];
  if (!rec) return null;

  try {
    const keys = [rec.r2_url || '', rec.thumbnail_url || ''].map(getR2KeyFromUrl).filter(Boolean);
    if (keys.length) await deleteR2Objects([...new Set(keys)] as string[]);
  } catch (e: any) {
    console.warn('Error removing screenshot from storage:', e?.message || e);
  }

  await sql`DELETE FROM screenshots WHERE id = ${id} AND workspace_id = ${wsId()}`;
  try { await emitSocketEvent('screenshot-deleted', { id, employee_id: rec.employee_id }, { toAdmins: true }); } catch {}
  return { employee_id: String(rec.employee_id) };
}
