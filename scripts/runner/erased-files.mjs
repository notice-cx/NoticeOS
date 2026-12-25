// runner/erased-files.mjs — finishes deleting what erased assets left behind:
// asks the ingest what is due, which deletes archive files on the way, then
// deletes the data panel folders it names (scripts/asset-folders.mjs).

import path from 'node:path';
import { ERASED_FILES_TIMEOUT_MS, finishErasedFiles } from '../erased-files.mjs';
import { localDoorFetch } from '../ingest-door.mjs';
import { PANEL_HISTORY_ROOT, PANEL_REPORTS_ROOT } from '../signal-panel-paths.mjs';
import { CONFIG, HOME_ROOT } from './config.mjs';
import { runtimeDoorOwnership } from './door-ownership.mjs';
import { isShuttingDown } from './lifecycle.mjs';
import { laneSkips, log } from './log.mjs';
import { operatorToken } from './operator-token.mjs';

export function erasedFilesUrl(config) {
  return `http://${config.ingestHost}:${config.ingestPort}/api/erased-files`;
}

// `analysis` holds reports an earlier release wrote; nothing writes there now.
const FOLDERS = { reports: PANEL_REPORTS_ROOT, history: PANEL_HISTORY_ROOT,
  others: ['downloads', 'analysis'].map((name) => path.join(path.dirname(PANEL_REPORTS_ROOT), name)),
  archive: async () => (await import('../host-backup.mjs')).readAnalyticalHistoryFolder({ repoRoot: HOME_ROOT }) };

const erasedFilesState = { skipping: null, running: false };

/**
 * One run. It stands down unless this runner's own child holds the ingest door:
 * another installation's store must never decide which folders go here.
 */
export async function runErasedFiles(runtime, deps = {}) {
  const {
    owned = async () => (await runtimeDoorOwnership(runtime)).owns === true,
    readToken = operatorToken,
    request = localDoorFetch,
    url = erasedFilesUrl(CONFIG),
    folders = FOLDERS,
    state = erasedFilesState,
    emit = log,
    stopped = () => isShuttingDown(),
  } = deps;
  const { skip, resume } = laneSkips('erased files', state, emit);

  if (stopped() || state.running) return null;
  if (!runtime.running || !runtime.ready) return skip('ingest is down/restarting');
  state.running = true;
  try {
    if (!await owned()) return skip('this runner does not hold the ingest door');
    const token = await readToken().catch(() => null);
    if (!token) return skip('no OPERATOR_TOKEN is configured for the ingest worker');
    const result = await finishErasedFiles({
      async call(body) {
        const response = await request(url, { method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(ERASED_FILES_TIMEOUT_MS),
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.json();
      },
      // Loaded when there is a folder to delete: it brings the panels' database library.
      deleteFolders: async (asset) => (await import('../asset-folders.mjs')).deleteAssetFolders(asset, folders),
    });
    resume();
    // No product is named: the log outlives its history.
    if (result.failed) emit('WARN', `erased files: ${result.failed} product(s) still have panel folders; the next run tries again`);
    if (result.tables) emit('INFO', `erased files: archived tables that hold older rows of every product stay in a history folder (${result.tables} erased product(s))`);
    return result;
  } catch (error) {
    return skip(`the run did not finish (${error.message})`);
  } finally { state.running = false; }
}
