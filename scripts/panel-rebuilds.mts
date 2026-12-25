// The panel rebuilds an import asks for: one per asset for each batch of files,
// after the batch's last file. Both schedulers hold one of these, the local
// runner for its installation and the customer clock for each workspace; each
// supplies how an asset is rebuilt.
//
// Authored TypeScript: `pnpm generate` writes the `.mjs` and `.d.mts` siblings.

import { isBingAiExportBatchId, type PanelRebuild, type PanelRebuildState } from '../packages/contract/src/bing-ai-export-files.mjs';

/** One file's request, after its import answered. `asset` is null when the file
 * brought nothing new. */
export interface PanelRebuildAsk {
  batch: string;
  asset: string | null;
  more: boolean;
}

// The asset id becomes a command argument, so it never starts with a dash.
const ASSET = /^[a-z0-9][a-z0-9.-]{0,252}$/u;

export function panelRebuildAsk(value: unknown): PanelRebuildAsk | null {
  if (!value || typeof value !== 'object' || Object.keys(value).sort().join(',') !== 'asset,batch,more') return null;
  const { batch, asset, more } = value as Record<string, unknown>;
  if (!isBingAiExportBatchId(batch) || typeof more !== 'boolean') return null;
  if (asset !== null && (typeof asset !== 'string' || !ASSET.test(asset))) return null;
  return { batch, asset, more };
}

/** How long a batch waits for its next file. A browser that closes partway
 * never sends the last one, and its imported files are still rebuilt. */
export const PANEL_REBUILD_HOLD_MS = 60_000;
/** How many batches' results stay readable. */
const KEPT_BATCHES = 50;

/** Rebuilds one asset. `begun` is called before it reads any archived file;
 * a file imported after that needs another rebuild. */
export type RebuildPanels = (asset: string, begun: () => void) => Promise<Extract<PanelRebuildState, 'finished' | 'failed' | 'skipped'>>;

export interface PanelRebuilds {
  ask(ask: PanelRebuildAsk): PanelRebuild[] | null;
  read(batch: string): PanelRebuild[] | null;
  close(): void;
}

interface Batch {
  /** Assets with a new file and no rebuild asked for since. */
  readonly due: Set<string>;
  readonly rebuilds: Map<string, PanelRebuild>;
  timer?: ReturnType<typeof setTimeout>;
}

export function createPanelRebuilds({ rebuild, holdMs = PANEL_REBUILD_HOLD_MS }: {
  rebuild: RebuildPanels;
  holdMs?: number;
}): PanelRebuilds {
  const batches = new Map<string, Batch>();
  // Rebuilds that have not begun: a later batch's files for the asset join these.
  const waiting = new Map<string, PanelRebuild>();
  let closed = false;

  function start(asset: string): PanelRebuild {
    const entry: PanelRebuild = { asset, state: 'waiting' };
    waiting.set(asset, entry);
    const leaveWaiting = () => { if (waiting.get(asset) === entry) waiting.delete(asset); };
    void Promise.resolve().then(() => rebuild(asset, () => { leaveWaiting(); entry.state = 'running'; }))
      .then(state => { entry.state = state; }, () => { entry.state = 'failed'; })
      .finally(leaveWaiting);
    return entry;
  }

  function release(batch: Batch): void {
    clearTimeout(batch.timer);
    batch.timer = undefined;
    for (const asset of batch.due) batch.rebuilds.set(asset, waiting.get(asset) ?? start(asset));
    batch.due.clear();
  }

  function read(id: string): PanelRebuild[] | null {
    const batch = batches.get(id);
    if (!batch) return null;
    return [...new Set([...batch.rebuilds.keys(), ...batch.due])].map(asset =>
      ({ asset, state: batch.due.has(asset) ? 'waiting' : batch.rebuilds.get(asset)!.state }));
  }

  return {
    ask({ batch: id, asset, more }) {
      if (closed) return null;
      let batch = batches.get(id);
      if (!batch) {
        // A batch that has imported nothing has nothing to rebuild or report.
        if (asset === null) return [];
        batches.set(id, batch = { due: new Set(), rebuilds: new Map() });
        for (const [old, { timer }] of batches) {
          if (batches.size <= KEPT_BATCHES) break;
          if (timer === undefined && old !== id) batches.delete(old);
        }
      }
      if (asset !== null) batch.due.add(asset);
      clearTimeout(batch.timer);
      if (more) {
        const held = batch;
        batch.timer = setTimeout(() => release(held), holdMs);
        // A held batch never keeps a stopping process open.
        (batch.timer as { unref?(): void }).unref?.();
      } else release(batch);
      return read(id);
    },
    read,
    close() {
      closed = true;
      for (const { timer } of batches.values()) clearTimeout(timer);
    },
  };
}
