import { AGENT_ACCESS_PATHS } from '../../../../scripts/agent-access.mjs';
import { WORKSPACE_SESSION_HEADER } from '../../../../scripts/browser-request-policy.mjs';
import { ApiError, type ApiTransport } from './api';
import { responseFields, responseInstant, responseList, responseNullable, responseString } from './response-value';

/** What an agent asks for, as its sign-in page shows it (agent-access.mts). */
export type AgentRequest = Readonly<{ client: Readonly<{ name: string; uri: string | null }>; scopes: readonly string[] }>;

/** What each scope lets an agent do in Notice, in the person's words. Agents
 * also ask for `tasks:*`, which reaches nothing here: tasks live in Ntasks,
 * where an agent signs in separately. */
const AGENT_ACCESS_WORDS: Readonly<Record<string, string>> = {
  'evidence:read': 'Read product reports, including revenue and costs, and research',
  'analysis:review': 'Read saved analysis runs, submit their results and propose search terms to track',
};

/** What an agent with these scopes may do in Notice. Any signed-in agent can list the workspaces. */
export function agentAccessWords(scopes: readonly string[]): readonly string[] {
  const words = scopes.flatMap(scope => AGENT_ACCESS_WORDS[scope] ?? []);
  return words.length > 0 ? words : ['List your workspaces'];
}

/** An agent the signed-in person allowed. `lastSeenAt` is its last sign-in or
 * renewal, null for an agent that keeps no renewable access. */
export interface ConnectedAgent {
  readonly clientId: string;
  readonly name: string;
  readonly scopes: readonly string[];
  readonly connectedAt: string;
  readonly lastSeenAt: string | null;
}

async function post(fetch: ApiTransport, path: string, body: unknown, signal?: AbortSignal, sessionId?: string): Promise<unknown> {
  const headers = new Headers({ accept: 'application/json', 'content-type': 'application/json' });
  if (sessionId !== undefined) headers.set(WORKSPACE_SESSION_HEADER, sessionId);
  const response = await fetch(path, { method: 'POST', body: JSON.stringify(body), headers, credentials: 'same-origin',
    mode: 'same-origin', cache: 'no-store', signal: AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]) });
  if (!response.ok) { void response.body?.cancel().catch(() => {}); throw new ApiError('Agent request rejected.', response.status); }
  return response.json();
}
export async function describeAgent(fetch: ApiTransport, query: string, signal: AbortSignal): Promise<AgentRequest> {
  const value = await post(fetch, AGENT_ACCESS_PATHS.request, { oauth_query: query }, signal);
  if (!value || typeof value !== 'object') throw new Error('Agent request is invalid.');
  const { client, scopes } = value as { client?: { name?: unknown; uri?: unknown }; scopes?: unknown };
  if (!client || typeof client.name !== 'string' || (client.uri !== null && typeof client.uri !== 'string')
    || !Array.isArray(scopes) || scopes.some(scope => typeof scope !== 'string')) throw new Error('Agent request is invalid.');
  return Object.freeze({ client: Object.freeze({ name: client.name, uri: client.uri as string | null }), scopes: Object.freeze(scopes as string[]) });
}
/** The person's decision; resolves to where the browser goes next. */
export async function decideAgent(fetch: ApiTransport, input: { query: string; sessionId: string; accept: boolean },
  signal: AbortSignal): Promise<string> {
  const value = await post(fetch, AGENT_ACCESS_PATHS.approve, { oauth_query: input.query, accept: input.accept }, signal, input.sessionId);
  const url = value && typeof value === 'object' && 'url' in value ? value.url : undefined;
  if (typeof url !== 'string' || !/^https?:\/\//u.test(url)) throw new Error('Agent redirect is invalid.');
  return url;
}
export async function fetchConnectedAgentsRequest(fetch: ApiTransport, signal?: AbortSignal): Promise<readonly ConnectedAgent[]> {
  const value = await post(fetch, AGENT_ACCESS_PATHS.connected, {}, signal);
  const agent = (item: unknown) => responseFields(item, { clientId: responseString, name: responseString,
    scopes: responseList(responseString), connectedAt: responseInstant, lastSeenAt: responseNullable(responseInstant) });
  if (!responseFields(value, { agents: responseList(agent) })) throw new Error('Connected agents are invalid.');
  return value.agents as readonly ConnectedAgent[];
}
export async function disconnectAgentRequest(fetch: ApiTransport, clientId: string): Promise<void> {
  await post(fetch, AGENT_ACCESS_PATHS.disconnect, { clientId });
}
