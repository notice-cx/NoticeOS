import { healthFailure } from './integration-health-store.js';
import { arrayField, asRecord } from './shared.js';

/** What DataForSEO's status codes say about a call, for the collector and its queue. */

const statusCode = (value: unknown): number | null => {
  const code = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(code) && code >= 0 ? code : null;
};
const isServerCode = (code: number | null): boolean => code !== null && code >= 50000 && code < 60000;

export const envelopeStatusOf = (body: unknown): number | null => statusCode(asRecord(body)?.status_code);
export const taskStatusOf = (body: unknown): number | null => statusCode(asRecord(arrayField(asRecord(body), 'tasks')[0])?.status_code);

/** The provider took the request and failed on that one task, as when a live
 * search passes its 120 seconds (50401). It says nothing about the next search,
 * unlike a refused call or a failing search engine (40101). */
export function failedOnItsOwn(body: unknown): boolean {
  return envelopeStatusOf(body) === 20000 && isServerCode(taskStatusOf(body));
}

/** The provider could not do this one task and says to submit it again: its
 * 5xxxx codes, 40101 (internal search-engine error) and 40103. */
export function taskMayBeResubmitted(body: unknown): boolean {
  const task = taskStatusOf(body);
  return isServerCode(task) || task === 40101 || task === 40103;
}

/** A failure about the call, which a second call may not have: HTTP 5xx, the
 * provider's 5xxxx codes on the envelope or its task, its 40101/40103 task
 * codes and 429. Every other 4xx is about what we asked for and would fail
 * identically again. */
export function isTransientResponse(status: number, body: unknown): boolean {
  if (status >= 500 || status === 429) return true;
  if (status < 200 || status >= 300) return false;
  return isServerCode(envelopeStatusOf(body)) || taskMayBeResubmitted(body);
}

/** The stored login was replaced after its approval. */
export const APPROVAL_CHANGED = 'dataforseo_approval_changed';

/** The login, the approval for it, the credit or the rate limit: no other search is
 * likely to be answered now. */
export function refusesAccount(code: string): boolean {
  return ['dataforseo_http_402', APPROVAL_CHANGED].includes(code) || ['access', 'budget', 'rate-limit'].includes(healthFailure(code).failure);
}
