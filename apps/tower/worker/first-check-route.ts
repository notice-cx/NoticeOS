import { withWorkspaceEntry, type WorkspaceProfile } from '../../../scripts/workspace-entry.mjs';
import { assetMutationRequest, firstCheckReadRequest } from '../../../scripts/workspace-operations.mjs';
import { jsonError } from './http';

interface FirstCheckEnv {
  NOTICEOS_CUSTOMER_SHADOW?: boolean;
  INGEST: { firstCheck?(original: Request): Promise<Response> };
}

/** Passes a first check to the ingest Worker, which alone holds the workspace's
 * Ntasks credential and admits the original request again. */
export async function handleFirstCheckRequest(request: Request, env: FirstCheckEnv, profile: WorkspaceProfile): Promise<Response | null> {
  if (!firstCheckReadRequest(request) && assetMutationRequest(request)?.kind !== 'first-check') return null;
  if (profile === 'standalone' || env.NOTICEOS_CUSTOMER_SHADOW || !env.INGEST.firstCheck) return jsonError('not_found', 404);
  try { return await withWorkspaceEntry(env, request.clone(), () => env.INGEST.firstCheck!(request.clone())); }
  catch { return jsonError('workspace_entry_unavailable', 403); }
}
