// Finishes deleting what erased assets left behind on a customer server, one
// workspace after another, beside the scheduled jobs (erased-files.mjs).

import { CUSTOMER_ERASED_FILES_URL } from './customer-collection.mjs';
import { ERASED_FILES_EVERY_MS, ERASED_FILES_TIMEOUT_MS, finishErasedFiles } from './erased-files.mjs';

/** `bindings` answers with the workspaces to ask about, `deleteFolders(workspaceId,
 * asset)` deletes one asset's folders in one of them. A workspace that fails
 * is asked again and does not hold back the others. */
export function customerErasedFiles({ worker, bindings, deleteFolders, log, now = Date.now }) {
  const stopping = new AbortController();
  let running, next = -Infinity;
  async function sweep() {
    for (const { workspaceId, serviceId } of bindings()) {
      if (stopping.signal.aborted) return;
      try {
        const { failed, tables } = await finishErasedFiles({
          async call(body) {
            const response = await worker.fetch(new Request(CUSTOMER_ERASED_FILES_URL, { method: 'POST',
              headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workspaceId, serviceId, ...body }),
              signal: AbortSignal.any([stopping.signal, AbortSignal.timeout(ERASED_FILES_TIMEOUT_MS)]) }));
            if (!response.ok) throw new Error('The erased files request was refused.');
            return response.json();
          },
          deleteFolders: asset => deleteFolders(workspaceId, asset),
        });
        if (failed) log({ event: 'erased-files', workspace: workspaceId, outcome: 'folders_left', failed });
        if (tables) log({ event: 'erased-files', workspace: workspaceId, outcome: 'archived_tables_kept', tables });
      } catch {
        if (!stopping.signal.aborted) log({ event: 'erased-files', workspace: workspaceId, outcome: 'failed' });
      }
    }
  }
  return {
    /** Starts a round when one is due. The caller does not wait for it. */
    tick() {
      if (running || stopping.signal.aborted || now() < next) return;
      next = now() + ERASED_FILES_EVERY_MS;
      running = sweep().finally(() => { running = undefined; });
    },
    async whenIdle() { await running; },
    async close() { stopping.abort(); await running; },
  };
}
