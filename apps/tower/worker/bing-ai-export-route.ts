import { BING_AI_EXPORT_BODY_MAX, type BingAiExportRebuilds, type BingAiExportResult } from '@noticeos/contract/bing-ai-export-files';
import type { CallContext } from '../../../packages/postgres/src/store.mjs';
import type { PanelRebuildAsk } from '../../../scripts/panel-rebuilds.mjs';
import type { WorkspaceProfile } from '../../../scripts/product-env.mjs';
import { withWorkspaceEntry } from '../../../scripts/workspace-entry.mjs';
import { bingAiExportRequest } from '../../../scripts/workspace-operations.mjs';
import { RUNNER_PANEL_REBUILDS_PATH } from '../shared/runner-lane';
import { crossOrigin } from './http';

/** The local runner's loopback door, or null where no local runner serves this
 * Tower. vite.config.ts defines it. */
declare const __RUNNER_DOOR__: string | null;

export interface BingAiExportEnv {
  NOTICEOS_CUSTOMER_SCHEDULES?: { fetch(request: Request): Promise<Response> };
  INGEST: { bingAiExports?(original: Request): Promise<Response> };
}

const SCHEDULER_TIMEOUT_MS = 5_000;

/**
 * Bing AI Performance exports: one file's import, the newest exports held, and
 * the panel rebuilds a batch of files asked for. The import is done by ingest.
 * The rebuild is asked for here rather than by the page, and the whole request
 * is kept alive past its connection, so closing the tab stops neither.
 */
export async function handleBingAiExportRequest(request: Request, env: BingAiExportEnv, ctx: CallContext,
  profile: WorkspaceProfile): Promise<Response> {
  // A body over the shared limit is never forwarded; the Tower page reads
  // 413 as the import's own too-large refusal.
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (request.method === 'POST' && declared > BING_AI_EXPORT_BODY_MAX) return Response.json({ error: 'too_large' }, { status: 413 });
  try {
    if (profile === 'standalone' && crossOrigin(request, new URL(request.url))) return Response.json({ error: 'forbidden' }, { status: 403 });
    const asked = await bingAiExportRequest(request);
    if (!env.INGEST.bingAiExports) return Response.json({ error: 'unavailable' }, { status: 503 });
    const serve = async (workspaceId: string | null): Promise<Response> => {
      if (asked.kind === 'rebuilds') return Response.json(await rebuildsFrom(env, workspaceId, asked.batch), { headers: { 'cache-control': 'no-store' } });
      if (asked.kind === 'held') return env.INGEST.bingAiExports!(request.clone());
      // A request that names no batch is a batch of its own.
      const batch = asked.batch ?? { id: crypto.randomUUID(), more: false };
      let asset: string | null = null;
      try {
        const response = await env.INGEST.bingAiExports!(request.clone());
        asset = importedAsset(await response.clone().json());
        return response;
      } finally {
        // The batch's last file releases it whether or not that file was imported.
        await rebuildsFrom(env, workspaceId, { batch: batch.id, asset, more: batch.more });
      }
    };
    const answer = profile === 'standalone' ? serve(null)
      : withWorkspaceEntry(env, request.clone(), call => serve(call.context.workspaceId));
    if (asked.kind === 'import') ctx.waitUntil(answer.catch(() => undefined));
    return await answer;
  } catch { return Response.json({ error: 'workspace_entry_unavailable' }, { status: 403 }); }
}

/** The asset whose panels now lack this file, or null when nothing changed for them. */
function importedAsset(result: BingAiExportResult): string | null {
  return result.outcome === 'imported' && !result.archived ? result.asset : null;
}

/** Ask the scheduler for a batch's rebuilds, or read them by batch id. The
 * workspace is the admitted one, never one the request names. The file is
 * already archived by now, so an unreachable scheduler is `rebuilds: null`,
 * not a failed import. */
async function rebuildsFrom(env: BingAiExportEnv, workspaceId: string | null, input: PanelRebuildAsk | string): Promise<BingAiExportRebuilds> {
  try {
    const reading = typeof input === 'string';
    const signal = AbortSignal.timeout(SCHEDULER_TIMEOUT_MS);
    const send = (body: unknown): RequestInit => reading ? { signal }
      : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal };
    let response: Response | undefined;
    if (workspaceId !== null) {
      response = await env.NOTICEOS_CUSTOMER_SCHEDULES?.fetch(new Request(
        `https://schedule.internal/${workspaceId}${reading ? `?rebuilds=${input}` : ''}`, send({ rebuild: input })));
    } else if (__RUNNER_DOOR__ !== null) {
      response = await fetch(`${__RUNNER_DOOR__}${RUNNER_PANEL_REBUILDS_PATH}${reading ? `?batch=${input}` : ''}`, send(input));
    }
    const { rebuilds } = response?.ok ? await response.json() as BingAiExportRebuilds : { rebuilds: null };
    return { rebuilds: Array.isArray(rebuilds) ? rebuilds : null };
  } catch { return { rebuilds: null }; }
}
