// A product recording its own release, with the key it already has
// (ASSET_TOKENS). The key may add a deploy of that one product and nothing else,
// so everything it may say is narrowed here before the shared writer sees it:
// the event is a deploy, it names the commit that went live, and its note ends
// with a line that says whose key recorded it.

import type { CreateAnnotationResult } from '@noticeos/contract';
import { RELEASE_NOTE_PREFIX } from '@noticeos/contract/release-annotations';
import { ANNOTATION_NOTE_MAX } from './annotations.js';
import { recordAnnotation } from './deploy-checks.js';
import { Issues, optionalString, requiredString } from './routes/validate.js';

/** A Git commit, short or whole: what `deployReferences` reads as one. */
const COMMIT = /^[0-9a-f]{7,40}$/;
/** Characters a line of plain text does not need; a store or a page may choke
 * on them, or show the text in another order than it was written. */
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;

/** The note's last line. The request cannot leave it out or write it away. */
export const recordedWith = (asset: string): string => `Recorded with the key of ${asset}`;

/**
 * Record one release of `asset`, which the caller has authenticated by that
 * product's key. The same commit sent again while it is the newest deploy is
 * one record, an existing record is never changed, and a check that is already
 * there stays as it is.
 */
export async function recordProductDeploy(
  env: IngestEnv,
  asset: string,
  body: Record<string, unknown>,
  nowMs: number = Date.now(),
): Promise<CreateAnnotationResult> {
  const issues = new Issues();
  const sender = `\n${recordedWith(asset)}`;
  const ref = requiredString(issues, body.ref, 'ref', 40);
  if (ref !== null && !COMMIT.test(ref)) {
    issues.add('ref', 'invalid_value', 'ref must be the commit that went live, 7 to 40 lowercase hex digits');
  }
  const note = optionalString(issues, body.note, 'note', ANNOTATION_NOTE_MAX - sender.length);
  if (note !== null && CONTROL.test(note)) {
    issues.add('note', 'invalid_value', 'note must be plain text without control characters');
  }
  if (note?.startsWith(RELEASE_NOTE_PREFIX)) {
    issues.add('note', 'reserved', `A note that starts with ${RELEASE_NOTE_PREFIX} is written by the release history import`);
  }
  if (!issues.ok) return { ok: false, error: 'validation', issues: issues.list };
  return recordAnnotation(
    env,
    { asset, kind: 'deploy', at: body.at as string | null | undefined, ref, note: `${note ?? 'Deploy'}${sender}` },
    nowMs,
    null,
    { byProduct: true },
  );
}
