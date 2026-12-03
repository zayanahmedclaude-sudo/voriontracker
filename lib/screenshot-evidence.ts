// Flagged screenshots are copied to evidence/ so the 14-day R2 lifecycle rule
// on screenshots/ can't delete them. Used by manual flags (Review queue) and by
// the agent's automatic "System evidence" flags.
import { copyR2Object, getR2KeyFromUrl } from '@/lib/r2';
import { queryRows, wsId } from '@/lib/db';
import { DEFAULT_STORAGE_SCOPE, getFlaggedEvidencePrefix } from '@/lib/screenshot-storage';

function imageExtension(rawUrl: string) {
  const path = (() => { try { return new URL(rawUrl).pathname; } catch { return rawUrl; } })();
  const ext = path.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
  if (ext === 'jpeg' || ext === 'jpg') return 'jpg';
  return ext === 'webp' || ext === 'png' ? ext : 'png';
}

export type EvidenceSource = { id: string; file_url: string | null; employee_id: string; captured_at: string | Date };

/** Copy one screenshot's R2 file into evidence/. Throws if the source isn't an R2 object. */
export async function copyScreenshotToEvidence(screenshot: EvidenceSource) {
  if (!screenshot.file_url) throw new Error('Screenshot has no file URL to flag');
  const sourceKey = getR2KeyFromUrl(screenshot.file_url);
  if (!sourceKey) throw new Error('Screenshot URL is not a recognized R2 object');
  if (sourceKey.startsWith('evidence/')) return { url: screenshot.file_url, name: sourceKey.split('/').pop() || 'evidence' };
  const name = `flagged-screenshot-${screenshot.id}.${imageExtension(screenshot.file_url)}`;
  const key = `${getFlaggedEvidencePrefix(DEFAULT_STORAGE_SCOPE, screenshot.employee_id, screenshot.captured_at)}${screenshot.id}-${name}`;
  const copied = await copyR2Object(sourceKey, key);
  return { url: copied.url, name };
}

/**
 * Give every flag on these screenshots that has no evidence copy yet a copy.
 * Best effort: a failed copy is logged and left for the next call; the flag
 * itself already keeps the database row out of retention.
 */
export async function copyFlaggedToEvidence(screenshotIds: string[]) {
  if (!screenshotIds.length) return 0;
  const rows = await queryRows(
    `SELECT f.id AS flag_id, s.id, s.file_url, s.employee_id, s.captured_at
       FROM screenshot_flags f
       JOIN screenshots s ON s.id = f.screenshot_id AND s.workspace_id = f.workspace_id
      WHERE f.screenshot_id = ANY($1::uuid[]) AND f.workspace_id = $2 AND f.flagged_screenshot_url IS NULL AND s.file_url IS NOT NULL`,
    [screenshotIds, wsId()],
  );
  let copied = 0;
  for (const row of rows as any[]) {
    try {
      const saved = await copyScreenshotToEvidence(row);
      await queryRows(
        `UPDATE screenshot_flags SET flagged_screenshot_url = $2, flagged_screenshot_name = $3 WHERE id = $1 AND workspace_id = $4 AND flagged_screenshot_url IS NULL`,
        [row.flag_id, saved.url, saved.name, wsId()],
      );
      copied++;
    } catch (e: any) {
      console.error('[screenshot-evidence] copy failed', row.id, e?.message || e);
    }
  }
  return copied;
}
