import type { CallContext } from '@noticeos/postgres';
import type { MutationActor } from '@noticeos/postgres/mutation-audit';
import { assetMutationRequest } from '../../../scripts/workspace-operations.mjs';
import { withWorkspaceEntry } from '../../../scripts/workspace-entry.mjs';
import { handleCreateAssetRequest, type AssetLifecycleWriter } from './asset-lifecycle-route';
import { handleAssetColumnRequest, type AssetColumnWriter } from './asset-column-route';
import { handleAssetEraseRequest } from './asset-erase-route';
import { handleAssetOrderRequest, type AssetOrderWriter } from './asset-order-route';
import { handleAnnotationRequest, type AnnotationWriter } from './annotation-route';
import { handleDecisionsRequest } from './decision-route';
import { narrowForIncident, writeDelegation } from './delegation';
import { writeWorkspaceGoal } from './product-goal';
import { writeWeeklyPlan } from './weekly-plan';
import { writeSourceMatch } from './source-match';
import { writeReleaseRecovery } from './release-recovery';
import { handleWatchWindowRequest, type WatchWindowWriter } from './watch-window-route';
import { handleFlagRequest } from './flag-route';
import { jsonError } from './http';
import { snapshotRpcData } from './rpc-data';

/** Only the reviewed existing asset/finding writes enter this dispatcher.
 * The standalone dispatcher stays out.
 * Each RPC receiver independently admits this original immutable message. */
export async function handleHostedAssetMutation(request: Request,
  env: { INGEST: AssetLifecycleWriter & AssetColumnWriter & AssetOrderWriter & AnnotationWriter & WatchWindowWriter },
  ctx: CallContext, compiledTimeZone: () => string): Promise<Response | null> {
  const selected = assetMutationRequest(request);
  if (!selected || selected.kind === 'first-check') return null;
  try {
    const proof = request.clone(), message = proof.clone(), url = new URL(proof.url);
    return await withWorkspaceEntry(env, proof, async call => {
      let receiverFailed = false;
      const ingest: AssetLifecycleWriter & AssetColumnWriter & AssetOrderWriter & AnnotationWriter & WatchWindowWriter = {
        async moveAsset(input) {
          try { return await snapshotRpcData(env.INGEST.moveAsset(input, proof.clone())); }
          catch (error) { receiverFailed = true; throw error; }
        },
        async createAsset(input) {
          try { return await snapshotRpcData(env.INGEST.createAsset(input, proof.clone())); }
          catch (error) { receiverFailed = true; throw error; }
        },
        async readAssetState(asset) {
          try { return await snapshotRpcData(env.INGEST.readAssetState(asset, proof.clone())); }
          catch (error) { receiverFailed = true; throw error; }
        },
        async writeAssetColumn(input) {
          try { return await snapshotRpcData(env.INGEST.writeAssetColumn(input, proof.clone())); }
          catch (error) { receiverFailed = true; throw error; }
        },
        async createAnnotation(input) {
          try { return await snapshotRpcData(env.INGEST.createAnnotation(input, proof.clone())); }
          catch (error) { receiverFailed = true; throw error; }
        },
        async createWatchWindow(input) {
          try { return await snapshotRpcData(env.INGEST.createWatchWindow(input, proof.clone())); }
          catch (error) { receiverFailed = true; throw error; }
        },
      };
      let response: Response;
      if (selected.kind === 'create') response = await handleCreateAssetRequest(message, url, ingest);
      else if (selected.kind === 'column') response = await handleAssetColumnRequest(message, url, ingest, selected.asset);
      else if (selected.kind === 'order') response = await handleAssetOrderRequest(message, url, ingest, selected.asset);
      else if (selected.kind === 'annotation') {
        response = await handleAnnotationRequest(message, url, ingest, selected.asset);
        if (response.ok) {
          const { annotation } = await response.clone().json() as { annotation: { kind: string; note: string | null } };
          // The note is saved first, so a retry after a failure here repeats only the narrowing.
          if (annotation.kind === 'incident') try {
            await call.withStore(ctx, store => store.write(tx => narrowForIncident(tx, selected.asset,
              { kinds: 'all', at: Date.now(), reason: annotation.note ?? '' }, call.context.principalId)));
          } catch { response = jsonError('incident_not_applied', 500); }
        }
      }
      else if (selected.kind === 'watch') response = await handleWatchWindowRequest(message, url, ingest, selected.asset);
      else {
        const context = call.context;
        if (context.principalKind !== 'person' || !context.sessionId) throw new Error('Mutation rejected.');
        const actor: MutationActor = Object.freeze({ workspaceId: context.workspaceId,
          principalId: context.principalId, sessionId: context.sessionId });
        response = await call.withStore(ctx, store => selected.kind === 'goal'
          ? writeWorkspaceGoal(message, store, selected.asset, context.principalId)
          : selected.kind === 'plan'
          ? writeWeeklyPlan(message, store, compiledTimeZone(), context.principalId)
          : selected.kind === 'source-match'
          ? writeSourceMatch(message, store, selected.asset, context.principalId)
          : selected.kind === 'recovery'
          // Only an owner manages members, so this fresh fact tells an owner from an operator.
          ? writeReleaseRecovery(message, store, selected.asset, { id: context.principalId, owner: context.allowedActions.includes('memberships.manage') })
          : selected.kind === 'delegation'
          ? writeDelegation(message, store, selected.asset, context.principalId)
          : selected.kind === 'erase'
          ? handleAssetEraseRequest(message, url, store, selected.asset, actor)
          : selected.kind === 'decision'
          ? handleDecisionsRequest(message, url, store, selected.asset, new Date().toISOString(), actor)
          : handleFlagRequest(message, url, store, selected.number, new Date().toISOString(), actor));
      }
      if (receiverFailed) throw new Error('Workspace receiver rejected the request.');
      // Never expose internal SQL/connection details from a failed hosted write.
      return response.status >= 500
        ? Response.json({ error: 'workspace_mutation_unavailable' }, { status: 503 }) : response;
    });
  } catch {
    return Response.json({ error: 'workspace_entry_unavailable' }, { status: 403 });
  }
}
