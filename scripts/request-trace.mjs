// No record of the requests this installation sends.
//
// Cloudflare's local runtime can write every request a Worker makes, with its
// full address, to SQLite files beside the local stores. Bing Webmaster takes
// its API key in the address, and a private calendar feed's address is itself
// the credential, so that record would hold both unencrypted. The runtime
// records unless told not to, and never deletes what it wrote.

import { rmSync } from 'node:fs';
import path from 'node:path';

/** Tells wrangler and the Cloudflare Vite plugin not to record requests. */
export const REQUEST_TRACE_OFF = Object.freeze({ X_LOCAL_OBSERVABILITY: 'false' });

/** The folder under the local state (`.wrangler/state`) the runtime records into. */
export const requestTraceFolder = (persistState) => path.join(persistState, 'v3', 'observability');

/**
 * Delete the record an earlier version left. The other local stores beside it
 * are never touched. A folder that cannot be deleted is reported, not thrown:
 * the server still starts, and the operator learns which folder to delete.
 *
 * @param {string} persistState
 * @param {{ remove?: typeof rmSync, warn?: (line: string) => void }} [io]
 */
export function removeRequestTrace(persistState, { remove = rmSync, warn = console.warn } = {}) {
  const folder = requestTraceFolder(persistState);
  try {
    remove(folder, { recursive: true, force: true });
  } catch (error) {
    warn(`[request-trace] could not delete ${folder} (${error?.code ?? 'unknown error'}). Delete it by hand: it can hold provider keys in plain text.`);
  }
}
