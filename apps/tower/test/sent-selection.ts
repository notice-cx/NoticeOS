import { WORKSPACE_SELECTION_HEADER, WORKSPACE_SESSION_HEADER } from '../../../scripts/browser-request-policy.mjs';
import { hostedTaskProof, hostedTaskRequest } from '../../../scripts/hosted-task-request.mjs';

/** A request a page sent, as the server's admission reads it. */
export function sentProof(...[input, init]: Parameters<typeof fetch>): Request {
  const request = new Request(input, init), task = hostedTaskRequest(request);
  return task ? hostedTaskProof(request, task) : request;
}

/** The workspace and session that request names. */
export function sentSelection(...sent: Parameters<typeof fetch>) {
  const { headers } = sentProof(...sent);
  return { workspaceId: headers.get(WORKSPACE_SELECTION_HEADER), sessionId: headers.get(WORKSPACE_SESSION_HEADER) };
}
