// No record of the requests this installation sends.
//
// Cloudflare's local runtime can write every request a Worker makes, with its
// full address, to SQLite files beside the local stores. Bing Webmaster takes
// its API key in the address, and the address of a private calendar feed or of
// a Slack or Discord webhook is itself the credential, so that record would
// hold all of them unencrypted. wrangler and the Vite plugin turn it on unless
// told not to, and nothing deletes what it wrote.

import { rmSync } from 'node:fs';
import path from 'node:path';

/** Tells wrangler and the Cloudflare Vite plugin not to record requests. */
export const REQUEST_TRACE_OFF = Object.freeze({ X_LOCAL_OBSERVABILITY: 'false' });

/** The folder under the local state (`.wrangler/state`) the runtime records into. */
export const requestTraceFolder = (persistState) => path.join(persistState, 'v3', 'observability');

/**
 * Delete the record an earlier version left. The other local stores beside it
 * are never touched. A folder that cannot be deleted is reported, not thrown:
 * the server still starts, and the operator learns which folder to delete. In a
 * container that is the folder on their computer (deploy/compose/compose.yaml),
 * because the path inside the container is not there.
 *
 * @param {string} persistState
 * @param {{ remove?: typeof rmSync, warn?: (line: string) => void, hostFolder?: string }} [io]
 */
export function removeRequestTrace(persistState, { remove = rmSync, warn = console.warn, hostFolder = process.env.NOTICEOS_HOST_FOLDER } = {}) {
  const folder = requestTraceFolder(persistState);
  try {
    remove(folder, { recursive: true, force: true });
  } catch (error) {
    const named = hostFolder ? requestTraceFolder(path.join(hostFolder, 'state', '.wrangler', 'state')) : folder;
    warn(`[request-trace] could not delete ${named} (${error?.code ?? 'unknown error'}). Delete it by hand: it can hold provider keys in plain text.`);
  }
}
