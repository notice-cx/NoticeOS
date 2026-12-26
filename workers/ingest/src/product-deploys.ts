// A product recording its own release, with the key it already has
// (ASSET_TOKENS). The key may add a deploy of that one product and nothing else,
// so everything it may say is narrowed here before the shared writer sees it:
// the event is a deploy that went live now, it names the commit, and its note
// ends with a line that says whose key recorded it.

import type { CreateAnnotationResult } from '@noticeos/contract';
import { deployReferences } from '@noticeos/contract/deploy-references';
import { RELEASE_NOTE_PREFIX } from '@noticeos/contract/release-annotations';
import { ANNOTATION_NOTE_MAX } from './annotations.js';
import { recordAnnotation } from './deploy-checks.js';
import { Issues, optionalString, requiredString } from './routes/validate.js';

/** A whole Git commit. A short one would be a second record of the same release. */
const COMMIT = /^[0-9a-f]{40}$/;
/** Characters a plain text does not need, apart from its tabs and line ends; a
 * store or a page may choke on them, or show the text in another order than it
 * was written. The sender (deploy/record-deploy) takes out the same ones. */
const CONTROL = /(?![\t\n])[\p{Cc}\p{Bidi_Control}]/u;

/** The note's last line. The request cannot leave it out or write it away. */
export const recordedWith = (asset: string): string => `Recorded with the key of ${asset}`;

/**
 * Record one release of `asset`, which the caller has authenticated by that
 * product's key. The same commit sent again while it is the newest deploy is
 * one record, an existing record is never changed, and a check that is already
 * there stays as it is.
 *
 * The deploy is always dated now. A task's check starts from its first recorded
 * deploy, so a key that could date one back could move that start: the next
 * deploy of the task, whoever sends it, would then close the check.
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
    issues.add('ref', 'invalid_value', 'ref must be the whole commit that went live, 40 lowercase hex digits');
  }
  if (body.at !== undefined && body.at !== null) {
    issues.add('at', 'not_accepted', "A product's release is recorded when it goes live; leave at out");
  }
  const note = optionalString(issues, body.note, 'note', ANNOTATION_NOTE_MAX - sender.length);
  if (note !== null && CONTROL.test(note)) {
    issues.add('note', 'invalid_value', 'note must be plain text without control characters');
  }
  if (note?.startsWith(RELEASE_NOTE_PREFIX)) {
    issues.add('note', 'reserved', `A note that starts with ${RELEASE_NOTE_PREFIX} is written by the release history import`);
  }
  if (!issues.ok) return { ok: false, error: 'validation', issues: issues.list };
  const deploy = { asset, kind: 'deploy' as const, ref, note: `${note ?? 'Deploy'}${sender}` };
  const result = await recordAnnotation(env, deploy, nowMs, null, { byProduct: true });
  if (!result.ok || result.created) return result;
  const named = deployReferences(deploy).tasks;
  const kept = deployReferences(result.annotation).tasks;
  const same = named.length === kept.length && named.every((task) => kept.includes(task));
  return named.length === 0 || same ? result : { ...result, check: 'other_tasks' };
}
