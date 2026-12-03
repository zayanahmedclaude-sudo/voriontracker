// Recording video files in R2 (live-view recordings and agent recordings).
//
// Recordings are uploaded straight to R2 (app/api/r2/client-upload) under
//   live-recordings/<employeeId>/…   and   recordings/<userId>/…
// and today no database row is saved for them, so retention and erasure work
// on the stored objects themselves: their upload time (LastModified) and the
// person id in the key. Only these two prefixes are ever touched — never
// screenshots/ or evidence/.

import { ListObjectsV2Command } from '@aws-sdk/client-s3';
import { deleteR2Objects, getR2Bucket, getR2Client, getR2KeyFromUrl } from './r2';

export const RECORDING_PREFIXES = ['live-recordings/', 'recordings/'] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The person a recording key belongs to, or null when the key isn't a recording key (pure). */
export function recordingOwner(key: string): string | null {
  const prefix = RECORDING_PREFIXES.find((p) => key.startsWith(p));
  if (!prefix) return null;
  const id = key.slice(prefix.length).split('/')[0];
  return UUID.test(id) ? id.toLowerCase() : null;
}

/** True when a key is a recording that retention may delete (pure). */
export function isExpiredRecording(key: string, lastModified: Date | undefined, cutoff: Date, held: Set<string>) {
  const owner = recordingOwner(key);
  if (!owner || held.has(owner)) return false;
  return !!lastModified && lastModified.getTime() < cutoff.getTime();
}

/** R2 key for a recording row's stored file, only when it is a recording key. */
export function recordingKeyFromRow(row: { blob_url?: unknown; blob_path?: unknown }) {
  const candidates = [getR2KeyFromUrl(row.blob_url), typeof row.blob_path === 'string' ? row.blob_path : null];
  return candidates.find((k): k is string => !!k && recordingOwner(k) !== null) || null;
}

type Deadline = { until: number };

async function sweep(prefixes: string[], keep: (key: string, lastModified?: Date) => boolean, deadline: Deadline) {
  const client = getR2Client();
  const Bucket = getR2Bucket();
  let files = 0, bytes = 0, done = true;
  for (const Prefix of prefixes) {
    let token: string | undefined;
    do {
      if (Date.now() >= deadline.until) return { files, bytes, done: false };
      const page = await client.send(new ListObjectsV2Command({ Bucket, Prefix, ContinuationToken: token, MaxKeys: 1000 }));
      const doomed = (page.Contents || []).filter((o) => o.Key && !keep(o.Key, o.LastModified));
      if (doomed.length) {
        files += await deleteR2Objects(doomed.map((o) => o.Key as string));
        bytes += doomed.reduce((a, o) => a + (o.Size || 0), 0);
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
  }
  return { files, bytes, done };
}

/** Retention: delete recording files uploaded before `cutoff`, except people on hold. */
export async function deleteRecordingFilesBefore(cutoff: Date, heldIds: string[], deadline: Deadline) {
  const held = new Set(heldIds.map((h) => h.toLowerCase()));
  return sweep([...RECORDING_PREFIXES], (key, lm) => !isExpiredRecording(key, lm, cutoff, held), deadline);
}

/** Erasure: delete every recording file of one person. */
export async function deleteRecordingFilesFor(employeeId: string, deadline: Deadline) {
  const id = employeeId.toLowerCase();
  if (!UUID.test(id)) throw new Error('Invalid person id');
  return sweep(RECORDING_PREFIXES.map((p) => `${p}${id}/`), () => false, deadline);
}
