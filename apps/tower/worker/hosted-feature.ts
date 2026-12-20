import { withWorkspaceEntry, type WorkspaceEntryCall } from '../../../scripts/workspace-entry.mjs';
import { snapshotRpcData } from './rpc-data';

/** Ask the ingest Worker with the original request, which it checks again. */
export type AskIngest = <T>(call: (proof: Request) => Promise<T>) => Promise<T>;

/** One feature in customer mode: the caller is admitted for this request, and
 * each ingest call carries that request as its proof. A call the ingest
 * refused never becomes an ordinary answer, whatever the route made of it. */
export async function answerHostedFeature(request: Request, env: object,
  run: (ask: AskIngest, call: WorkspaceEntryCall) => Promise<Response>): Promise<Response> {
  try {
    const proof = request.clone();
    return await withWorkspaceEntry(env, proof, async call => {
      let refused = false;
      const ask: AskIngest = async work => {
        try { return await snapshotRpcData(work(proof.clone())); }
        catch (error) { refused = true; throw error; }
      };
      const response = await run(ask, call);
      if (refused) throw new Error('Workspace receiver rejected the request.');
      return response;
    });
  } catch { return Response.json({ error: 'workspace_entry_unavailable' }, { status: 403 }); }
}
