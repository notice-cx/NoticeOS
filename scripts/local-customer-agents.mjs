import path from 'node:path';
import { openIdentity } from '../packages/postgres/src/identity.mjs';
import { bearerToken } from './agent-access.mjs';
import { WORKSPACE_SELECTION_HEADER } from './browser-request-policy.mjs';
import { createHostedMcp, MCP_PATH } from './hosted-mcp.mjs';
import { createPanelOperations } from './panel-mcp.mjs';
import { createWorkspaceAdmission } from './workspace-admission.mjs';

/** How long one agent call may take: a panel query has 30 seconds of its own
 * and may wait behind the queries already running. */
export const AGENT_CALL_LIMIT_MS = 90_000;

/** The customer server's one endpoint for signed-in agents: the tools a
 * standalone installation offers, in every workspace its person belongs to.
 * The server answers here because the panels are files beside it. Reports and
 * journeys go to the Tower Worker, which admits each call again. A request
 * that names its workspace in a header, or carries no agent token, is the
 * Worker's own to answer. */
export async function openCustomerAgents({ identityDatabase, identitySecret, publicOrigin, localTowerOrigin, ntasksOrigin, reportRoot, readModels }) {
  const identity = await openIdentity({ connectionString: identityDatabase, trustedOrigin: publicOrigin, localTowerOrigin, sessionSecret: identitySecret });
  const admission = createWorkspaceAdmission({ kind: 'hosted', profile: Symbol('customer agents'), trustedOrigin: publicOrigin, localTowerOrigin,
    membership: async () => null, agent: identity.agentAuthority });
  const handle = createHostedMcp({ profile: 'hosted', trustedOrigin: publicOrigin, localTowerOrigin, readModels,
    agents: { verify: identity.agentToken, workspaces: identity.agentWorkspaces },
    panels: createPanelOperations({ admission, root: workspaceId => path.join(reportRoot, workspaceId, 'reports') }),
    ...(ntasksOrigin ? { taskHome: async () => ({ kind: 'ntasks', origin: ntasksOrigin }) } : {}) });
  return Object.freeze({ handle, close: identity.close,
    answers: (pathname, headers) => pathname === MCP_PATH && headers[WORKSPACE_SELECTION_HEADER] === undefined
      && typeof bearerToken(new Headers({ authorization: headers.authorization ?? '' })) === 'string' });
}
