/** The two MCP tools an agent reviews a saved analysis run with: one reads the
 * run, the other records its result. The Tower Worker runs them
 * (apps/tower/worker/mcp-route.ts) and a hosted MCP endpoint lists them
 * (scripts/hosted-mcp.mts). They exist only for a signed-in agent: the result
 * names the person and the client that submitted it. */
import type { McpTool } from './mcp-protocol.mjs';
import { AGENT_REVIEW_COMMANDS, ANALYSIS_REVIEW_SCOPE } from './agent-access.mjs';

export const READ_ANALYSIS_RUN = 'read_analysis_run';
export const COMPLETE_ANALYSIS_RUN = 'complete_analysis_run';
const RUN = Object.freeze({ workflowId: { type: 'string', format: 'uuid' }, runId: { type: 'string', format: 'uuid' } });

export const ANALYSIS_RUN_TOOLS: readonly McpTool[] = Object.freeze([Object.freeze({
  name: READ_ANALYSIS_RUN,
  description: 'Read one saved analysis run: its instructions, its saved evidence with citation IDs, and its result once there is one. '
    + 'The task that assigns a run gives both IDs.',
  inputSchema: Object.freeze({ type: 'object', properties: RUN, required: ['workflowId', 'runId'], additionalProperties: false }),
  annotations: Object.freeze({ readOnlyHint: true, idempotentHint: true, openWorldHint: false }),
}), Object.freeze({
  name: COMPLETE_ANALYSIS_RUN,
  description: 'Record the one result of a saved analysis run. Every finding cites citation IDs from that run, and only the outcome "findings" has any. '
    + 'A recorded result cannot be changed. This does not collect data or create tasks.',
  inputSchema: Object.freeze({
    type: 'object', required: ['workflowId', 'runId', 'result'], additionalProperties: false,
    properties: { ...RUN, result: {
      type: 'object', required: ['outcome', 'summary', 'findings'], additionalProperties: false,
      properties: {
        outcome: { enum: ['findings', 'no-action', 'insufficient-evidence', 'failed'] },
        summary: { type: 'string', maxLength: 2_000 },
        findings: { type: 'array', maxItems: 20, items: {
          type: 'object', required: ['title', 'detail', 'citationIds'], additionalProperties: false,
          properties: { title: { type: 'string', maxLength: 160 }, detail: { type: 'string', maxLength: 1_000 },
            citationIds: { type: 'array', uniqueItems: true, minItems: 1, maxItems: 12, items: { type: 'string' } } },
        } },
      },
    } },
  }),
  annotations: Object.freeze({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }),
})]);
export const isAnalysisRunTool = (name: unknown): boolean => ANALYSIS_RUN_TOOLS.some(tool => tool.name === name);

/** How an agent opens and submits one run, as the task that assigns it says.
 * `origin` is the server's own address, where a person connects an agent. */
export function analysisRunSteps(run: { readonly workspaceId: string; readonly workflowId: string; readonly runId: string }, origin: string): string {
  const ids = JSON.stringify({ workspace: run.workspaceId, workflowId: run.workflowId, runId: run.runId });
  return `## Steps for an agent

1. Read the run with the Notice tool \`${READ_ANALYSIS_RUN}\`:

   \`${ids}\`

2. Follow the instructions it returns, with its saved evidence only.
3. Record the result with \`${COMPLETE_ANALYSIS_RUN}\`: the same three values and \`result\`. A recorded result cannot be changed.
4. Close this task.

If Notice refuses the call because it needs \`${ANALYSIS_REVIEW_SCOPE}\`, ask the person you work for to run this in a terminal and select **Allow**. Then start a new session.

- Claude Code: \`${AGENT_REVIEW_COMMANDS.claude}\`
- Codex: \`${AGENT_REVIEW_COMMANDS.codex}\`

If you have no Notice tools, the person connects you first: ${new URL('/settings/agents', origin).href}`;
}
