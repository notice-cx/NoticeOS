/** NoticeOS's one MCP endpoint in a hosted or demo deployment, and on a
 * standalone installation's own machine (local-mcp.mjs, over stdio):
 * one connection and one sign-in for every feature in every workspace its
 * person belongs to. The demo's task tools run in the demo's own Ntasks; an
 * installation's tasks live in Ntasks, whose own endpoint serves their tools,
 * so the standalone and hosted endpoints list none. The read-model tools run
 * in the Tower Worker, and this endpoint forwards each such call there under
 * the same token. Every tool but list_workspaces
 * names its workspace, and admission checks the person's membership and role
 * there on each call, so a token reaches exactly what its person currently
 * may, workspace by workspace.
 *
 * Hosted, every request carries an agent access token (agent-access.mts); one
 * without gets a 401 naming where to sign in, and a call outside the token's
 * scopes a 403 naming the scope. The demo takes no credential and reads only.
 * Standalone takes no credential either: whoever may start its process
 * operates the installation, in its one workspace.
 *
 * The panel tools (panel-mcp.mts) run here too, where `panels` is given:
 * they read published panel files, which only this side of the Worker can.
 * Agents may save journeys only on a standalone installation; a hosted
 * endpoint offers get_journeys, which the Worker answers like a read model.
 * Everywhere but the demo an agent may propose search terms to track, which
 * the Worker files for a person to accept or decline. Hosted only, an agent
 * may read a saved analysis run and submit its result (analysis-run-tools.mts).
 */
import { createBrowserRequestPolicy, WORKSPACE_SELECTION_HEADER } from './browser-request-policy.mjs';
import { ACTOR_HEADER, McpToolError, serveMcp, type McpMessage, type McpServer, type McpTool } from './mcp-protocol.mjs';
import { AGENT_RESOURCE_PATH, AGENT_SCOPES, ANALYSIS_REVIEW_SCOPE, AGENT_SERVER_INFO, bearerChallenge, bearerToken, scopesSatisfy } from './agent-access.mjs';
import { noTasksGuide, noTasksInstructions, NO_TASK_SERVICE, ntasksGuide, ntasksInstructions, ntasksTaskHome, TASK_GUIDE_TOOL, TASK_HOME_UNKNOWN, TASK_MCP_TOOLS,
  taskGuide, taskInstructions } from './hosted-task-mcp.mjs';
import { READ_MODEL_TOOLS } from './read-model-tools.mjs';
import { ANALYSIS_RUN_TOOLS, isAnalysisRunTool } from './analysis-run-tools.mjs';
import { PROPOSE_SEARCH_TERMS, PROPOSE_SEARCH_TERMS_TOOL } from './search-term-tools.mjs';
import { PANEL_MCP_TOOLS, type PanelOperations } from './panel-mcp.mjs';
import { JOURNEY_MCP_TOOLS, JOURNEY_READ_TOOL } from './journey-mcp.mjs';
import { AdmissionRefused } from './workspace-admission.mjs';

export const MCP_PATH = AGENT_RESOURCE_PATH;
/** Marks this endpoint's own forwarded call to the Worker's read-model tools,
 * so a front door passes it through rather than answering it again. Routing
 * only: the Worker admits the forwarded call like any other. */
export const READ_MODELS_HEADER = 'x-noticeos-mcp-part';
const BODY_BYTES = 256 * 1024;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

export interface HostedMcpWorkspace {
  readonly workspaceId: string;
  readonly displayName: string;
  readonly role: 'owner' | 'operator' | 'viewer';
  readonly status: 'active' | 'provisioning' | 'suspended';
}
export interface HostedMcpOptions {
  readonly profile: 'hosted' | 'demo' | 'standalone';
  readonly trustedOrigin: string;
  /** Set only when the deployment declares its private-network address as the trusted origin. */
  readonly localTowerOrigin?: string;
  readonly demoWorkspaceId?: string;
  /** Standalone only, and required there: the installation's one workspace. */
  readonly standaloneWorkspaceId?: string;
  /** Demo only, and required there: runs each task tool in the demo's own
   * Ntasks, whose tools take these names and arguments, as a visitor who may only read. */
  readonly taskTools?: (name: string, args: Readonly<Record<string, unknown>>) => Promise<unknown>;
  /** Hosted only, and required there: the request's verified token, and its
   * person's workspaces, or the one a call names. The full list is cut short, so
   * it cannot say that a workspace is not theirs. Admission verifies again, per
   * workspace, per call. */
  readonly agents?: {
    verify(request: Request): Promise<{ readonly scopes: readonly string[] } | null>;
    workspaces(request: Request, workspaceId?: string): Promise<readonly HostedMcpWorkspace[] | null>;
  };
  /** Sends one read-model MCP call to the Tower Worker. Without it, only the
   * task tools are offered. */
  readonly readModels?: (request: Request) => Promise<Response>;
  /** Reads published panels. Without it, the panel tools are not offered. */
  readonly panels?: PanelOperations;
  /** Standalone only: the Tower's typed journey resource; never collects. */
  readonly journeys?: (request: Request) => Promise<Response>;
  /** Never the demo's, and required standalone: where the installation's tasks
   * live, read for each request. A hosted deployment without it has no task service. Agents use Ntasks's own MCP endpoint, and the
   * instructions and guide here name that address. `forTaskTool` waits for the
   * ingest's current answer before a task tool is refused with where the tasks
   * are; otherwise the wait is short, then the ingest's last answer stands. */
  readonly taskHome?: (options: { readonly forTaskTool: boolean }) => Promise<TaskHome>;
}
/** Where an installation's tasks live: Ntasks at `origin` (null while the
 * ingest cannot say), `none` while no task service is connected, or `unknown`
 * when its ingest has never said. */
export type TaskHome = { readonly kind: 'none' | 'unknown' } | { readonly kind: 'ntasks'; readonly origin: string | null };
/** A hosted deployment that names no task service has none. */
const NO_TASKS: TaskHome = Object.freeze({ kind: 'none' });
const REFUSED = 'refused: this workspace, project or task is not available to you, or the change was not accepted';
/** A tool's failure as the caller may read it: its own answer, or one answer
 * for every other failure, since which check refused is not the caller's to learn. */
function toolRefusal(error: unknown): McpToolError {
  return error instanceof McpToolError ? error : new McpToolError(REFUSED);
}

const WORKSPACE = Object.freeze({ type: 'string', description: 'The workspaceId from list_workspaces.' });
/** Every tool but list_workspaces names its workspace. */
function inWorkspace<T extends McpTool>(tool: T): T {
  const schema = tool.inputSchema as { properties?: Record<string, unknown>; required?: readonly string[] };
  return Object.freeze({ ...tool, inputSchema: Object.freeze({ ...schema,
    properties: { workspace: WORKSPACE, ...(schema.properties ?? {}) }, required: ['workspace', ...(schema.required ?? [])] }) });
}
const LIST_WORKSPACES: McpTool = Object.freeze({ name: 'list_workspaces',
  description: 'List the workspaces you can use here, with your role and what this connection may do in each.',
  inputSchema: Object.freeze({ type: 'object', properties: {}, required: [], additionalProperties: false }),
  annotations: Object.freeze({ readOnlyHint: true, idempotentHint: true, openWorldHint: false }) });
/** The rules for task work, in any workspace: what a repository's
 * instructions point at instead of copying them. */
const GET_TASK_GUIDE: McpTool = Object.freeze({ name: TASK_GUIDE_TOOL,
  description: 'The rules for working with Notice tasks, as Markdown with a version: the workflow from list_workspaces to close_task, '
    + 'how to write and close a task, when a person decides, and how to read asset data. Read it before task work.',
  inputSchema: Object.freeze({ type: 'object', properties: {}, required: [], additionalProperties: false }),
  annotations: Object.freeze({ readOnlyHint: true, idempotentHint: true, openWorldHint: false }) });
const GET_NTASKS_GUIDE: McpTool = Object.freeze({ ...GET_TASK_GUIDE,
  description: 'Where this installation\'s tasks live and the Ntasks address to connect to for them, as Markdown with a version, '
    + 'and how to read asset data. Read it before task work.' });
const TASK_TOOLS = TASK_MCP_TOOLS.map(inWorkspace);
const READ_TOOLS = READ_MODEL_TOOLS.map(tool => inWorkspace({ ...tool,
  annotations: Object.freeze({ readOnlyHint: true, idempotentHint: true, openWorldHint: false }) }));
const PANEL_TOOLS = PANEL_MCP_TOOLS.map(inWorkspace);
const JOURNEY_TOOLS = JOURNEY_MCP_TOOLS.map(inWorkspace);
const HOSTED_JOURNEY_TOOLS = [inWorkspace(JOURNEY_READ_TOOL)];
const PROPOSAL_TOOLS = [inWorkspace(PROPOSE_SEARCH_TERMS_TOOL)];
const REVIEW_TOOLS = ANALYSIS_RUN_TOOLS.map(inWorkspace);
/** The scopes a call needs; list_workspaces needs only a valid token. */
function scopesFor(name: string): readonly string[] {
  const task = TASK_MCP_TOOLS.find(tool => tool.name === name);
  if (task) return [task.annotations.readOnlyHint === false ? 'tasks:write' : 'tasks:read'];
  // The scope an agent submits its review of the evidence under.
  if (name === PROPOSE_SEARCH_TERMS || isAnalysisRunTool(name)) return [ANALYSIS_REVIEW_SCOPE];
  return [...READ_MODEL_TOOLS, ...PANEL_MCP_TOOLS, JOURNEY_READ_TOOL].some(tool => tool.name === name) ? ['evidence:read'] : [];
}
/** What a token may do in a workspace: its scopes, bounded by the role. */
function access(scopes: readonly string[], workspace: HostedMcpWorkspace): string[] {
  if (workspace.status !== 'active') return [];
  return scopes.filter(scope => Object.hasOwn(AGENT_SCOPES, scope)
    && (workspace.role !== 'viewer' || AGENT_SCOPES[scope]!.every(action => action.endsWith('.read'))));
}

export function createHostedMcp(options: HostedMcpOptions): (original: Request) => Promise<Response> {
  const origin = createBrowserRequestPolicy(options.trustedOrigin, options.localTowerOrigin).origin;
  const { profile, agents, readModels, panels, journeys, taskHome, taskTools } = options;
  if (!['hosted', 'demo', 'standalone'].includes(profile)
    || (profile === 'demo') !== (typeof taskTools === 'function') || profile !== 'demo' && taskTools !== undefined
    || profile === 'standalone' && typeof taskHome !== 'function' || taskHome !== undefined && (profile === 'demo' || typeof taskHome !== 'function')
    || readModels !== undefined && typeof readModels !== 'function'
    || panels !== undefined && typeof panels?.read !== 'function'
    || journeys !== undefined && (profile !== 'standalone' || typeof journeys !== 'function')) throw new Error('MCP configuration refused');
  /** The one workspace a demo or standalone endpoint serves. */
  const named = profile === 'demo' ? options.demoWorkspaceId : options.standaloneWorkspaceId;
  const only = profile !== 'hosted' && typeof named === 'string' && UUID.test(named) ? named : undefined;
  if (profile !== 'hosted' && (!only || agents !== undefined
      || (profile === 'demo' ? options.standaloneWorkspaceId : options.demoWorkspaceId) !== undefined)
    || profile === 'hosted' && (options.demoWorkspaceId !== undefined || options.standaloneWorkspaceId !== undefined || !agents
      || typeof agents.verify !== 'function' || typeof agents.workspaces !== 'function')) throw new Error('MCP configuration refused');
  const evidence: readonly McpTool[] = [...(readModels ? READ_TOOLS : []), ...(panels ? PANEL_TOOLS : []),
    ...(readModels && profile !== 'demo' ? PROPOSAL_TOOLS : []), ...(readModels && profile === 'hosted' ? REVIEW_TOOLS : []),
    ...(journeys ? JOURNEY_TOOLS : profile === 'hosted' && readModels ? HOSTED_JOURNEY_TOOLS : [])];
  // Elsewhere than the demo the task tools are callable but not listed, so a
  // client that listed them before the tasks moved to Ntasks learns where they are.
  const tools: readonly McpTool[] = Object.freeze([LIST_WORKSPACES, profile === 'demo' ? GET_TASK_GUIDE : GET_NTASKS_GUIDE, ...TASK_TOOLS, ...evidence]);
  const withoutTasks: readonly McpTool[] = Object.freeze([LIST_WORKSPACES, GET_NTASKS_GUIDE, ...evidence]);
  const invalid = (message: string) => Response.json({ jsonrpc: '2.0', id: null, error: { code: -32600, message } },
    { status: 400, headers: { 'cache-control': 'no-store' } });
  const refused = () => new McpToolError(REFUSED);
  /** Why admission refused a call, when the caller's own membership shows it:
   * never more than list_workspaces tells about a workspace. Null otherwise. */
  async function accessRefusal(original: Request, workspaceId: string, name: string, scopes: readonly string[]): Promise<McpToolError | null> {
    const workspaces = await agents!.workspaces(original, workspaceId).catch(() => null);
    if (!workspaces) return null;
    const found = workspaces.find(entry => entry.workspaceId === workspaceId);
    if (!found) return new McpToolError(`refused: workspace ${workspaceId} is not one of yours; list_workspaces lists yours.`);
    if (found.status !== 'active') return new McpToolError(`refused: workspace ${workspaceId} (${found.displayName}) is ${found.status}; its tasks cannot be read or changed now.`);
    // The token's own scopes were checked before the call, so what is missing here is the role.
    if (!scopesSatisfy(access(scopes, found), scopesFor(name))) {
      return new McpToolError(`refused: the person you work for is a ${found.role} in workspace ${workspaceId} (${found.displayName}), `
        + 'and this call needs an owner or operator there. Signing in again does not change that.');
    }
    return null;
  }
  const demoInstructions = taskInstructions(Boolean(panels));
  const demoGuide = taskGuide(Boolean(panels));

  /** One read-model call, as the Worker's own MCP endpoint answers it. */
  async function readModel(original: Request, name: string, workspaceId: string, args: Record<string, unknown>): Promise<unknown> {
    const authorization = original.headers.get('authorization');
    // Hosted, the token says who is asking.
    const actor = profile === 'standalone' ? original.headers.get(ACTOR_HEADER) : null;
    const forwarded = new Request(origin + MCP_PATH, { method: 'POST', signal: original.signal, headers: {
      'content-type': 'application/json', 'mcp-protocol-version': '2025-06-18', [READ_MODELS_HEADER]: 'read-models',
      [WORKSPACE_SELECTION_HEADER]: workspaceId, ...(authorization ? { authorization } : {}), ...(actor === null ? {} : { [ACTOR_HEADER]: actor }) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    const response = await readModels!(forwarded);
    if (response.status === 401 || response.status === 403) { await response.body?.cancel(); throw refused(); }
    const reply = await response.json() as { result?: { isError?: boolean; content?: { text?: unknown }[]; structuredContent?: unknown };
      error?: { code?: unknown; message?: unknown } };
    if (reply.result?.isError) {
      const text = reply.result.content?.[0]?.text;
      throw new McpToolError(typeof text === 'string' ? text : 'the read model refused this call');
    }
    if (reply.error) {
      if (reply.error.code === -32602 && typeof reply.error.message === 'string') throw new McpToolError(`invalid arguments: ${reply.error.message}`);
      throw new Error('Read-model call failed.');
    }
    return reply.result?.structuredContent;
  }

  return async original => {
    let url: URL;
    try { url = new URL(original.url); } catch { return invalid('invalid request'); }
    if (url.origin !== origin || url.pathname !== MCP_PATH || url.search || url.hash || url.username || url.password) {
      return invalid('invalid request');
    }
    const bearer = bearerToken(original.headers);
    let scopes: readonly string[] | null = null;
    if (agents) {
      if (bearer === null || bearer === false) return bearerChallenge(origin, bearer === false ? { error: 'invalid_token' } : undefined);
      let token: Awaited<ReturnType<typeof agents.verify>>;
      try { token = await agents.verify(original); } catch { token = null; }
      if (!token) return bearerChallenge(origin, { error: 'invalid_token' });
      scopes = token.scopes;
    } else if (bearer !== null) return invalid('this endpoint takes no credentials');
    // The parsed body is not forwarded: admission reads only request metadata.
    const proof = new Request(original.url, { method: original.method, headers: new Headers(original.headers), signal: original.signal });
    // The demo's task tools run in its own Ntasks; every other endpoint's tasks are elsewhere.
    const home = profile === 'demo' ? null : taskHome ? await taskHome({ forTaskTool: false }) : NO_TASKS;
    const noTasks = home?.kind === 'none' ? NO_TASK_SERVICE : TASK_HOME_UNKNOWN;
    const instructions = home === null ? demoInstructions : home.kind === 'ntasks' ? ntasksInstructions(home.origin, Boolean(panels))
      : noTasksInstructions(Boolean(panels), noTasks);
    const guide = home === null ? demoGuide : home.kind === 'ntasks' ? ntasksGuide(home.origin, Boolean(panels)) : noTasksGuide(Boolean(panels), noTasks);
    const server: McpServer = { info: AGENT_SERVER_INFO, instructions, tools, ...(home === null ? {} : { listed: withoutTasks }), async call(name, args) {
      if (name === TASK_GUIDE_TOOL) {
        if (Object.keys(args).length) throw new McpToolError(`invalid arguments: ${TASK_GUIDE_TOOL} takes none`);
        return guide;
      }
      if (name === 'list_workspaces') {
        if (Object.keys(args).length) throw new McpToolError('invalid arguments: list_workspaces takes none');
        // The guide's version, so an agent that read the guide reads it again only when it changed.
        const guideVersion = guide.version;
        if (profile === 'demo') return { guideVersion, workspaces: [{ workspaceId: only, name: 'Demo', role: 'viewer', status: 'active', access: ['tasks:read', 'evidence:read'] }] };
        if (profile === 'standalone') return { guideVersion, workspaces: [{ workspaceId: only, name: 'This installation', role: 'owner', status: 'active',
          access: [...(readModels || panels ? ['evidence:read'] : []), ...(readModels ? ['search-terms:propose'] : []), ...(journeys ? ['journeys:read', 'journeys:write'] : [])] }] };
        const workspaces = await agents!.workspaces(original).catch(() => null);
        if (!workspaces) throw refused();
        return { guideVersion, workspaces: workspaces.map(workspace => ({ workspaceId: workspace.workspaceId, name: workspace.displayName,
          role: workspace.role, status: workspace.status, access: access(scopes!, workspace) })) };
      }
      const { workspace, ...rest } = args;
      if (typeof workspace !== 'string' || !UUID.test(workspace) || (only && workspace !== only)) {
        throw new McpToolError('invalid arguments: workspace (a workspaceId from list_workspaces)');
      }
      const task = TASK_MCP_TOOLS.find(tool => tool.name === name);
      const panel = panels ? PANEL_MCP_TOOLS.find(tool => tool.name === name) : undefined;
      const journey = journeys ? JOURNEY_MCP_TOOLS.find(tool => tool.name === name) : undefined;
      if (task && home !== null) {
        // Where the tasks are, on the ingest's current answer rather than the request's quick read.
        const current = taskHome ? await taskHome({ forTaskTool: true }) : home;
        if (current.kind === 'ntasks') throw new McpToolError(`refused: ${ntasksTaskHome(current.origin)} Nothing was read or changed.`);
        if (current.kind === 'none') throw new McpToolError(`refused: ${NO_TASK_SERVICE} Nothing was read or changed.`);
        throw new McpToolError('unavailable: The installation\'s ingest did not answer, so it is unknown whether its tasks live in Ntasks; nothing was read or changed.');
      }
      // The Worker lets a viewer's agent read a run, as the viewer may in the
      // Tower. This access is to review one, which a viewer cannot, so the tools
      // answer what list_workspaces shows: this person has no such access there.
      if (agents && isAnalysisRunTool(name)) {
        const refusal = await accessRefusal(original, workspace, name, scopes!);
        if (refusal) throw refusal;
      }
      try {
        if (task) return await taskTools!(name, { workspace, ...rest });
        if (panel) return await panel.run({ proof, workspaceId: workspace, operations: panels! }, rest);
        if (journey) return await journey.run({ proof, workspaceId: workspace, transport: journeys! }, rest);
        return await readModel(original, name, workspace, rest);
      } catch (error) {
        if (agents && error instanceof AdmissionRefused) throw await accessRefusal(original, workspace, name, scopes!) ?? toolRefusal(error);
        throw toolRefusal(error);
      }
    } };
    const authorize = scopes === null ? undefined : (message: McpMessage) => {
      if (message.method !== 'tools/call') return null;
      const needed = scopesFor(String(message.params.name));
      return scopesSatisfy(scopes!, needed) ? null : bearerChallenge(origin, { error: 'insufficient_scope', scopes: needed });
    };
    return serveMcp(original, server, { origin, maxBytes: BODY_BYTES, ...(authorize ? { authorize } : {}) });
  };
}
