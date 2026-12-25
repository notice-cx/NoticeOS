/** The one MCP tool that asks to change an asset's tracked search terms. It
 * files a proposal and nothing else: accepting, declining and ending one are
 * settings changes, which no tool offers. The Tower Worker runs it
 * (apps/tower/worker/mcp-route.ts) and the MCP endpoint lists it
 * (scripts/hosted-mcp.mts); `search_terms`, its read, is a read model. */
import type { McpTool } from './mcp-protocol.mjs';
import { KEYWORD_IDEAS_REPORT_USD, SEARCH_TERM_MAX_LENGTH, SEARCH_TERM_REASON_MAX_LENGTH, SERP_PANEL_QUERY_LIMIT } from '../packages/contract/src/search-terms.mjs';

export const PROPOSE_SEARCH_TERMS = 'propose_search_terms';
export const PROPOSE_SEARCH_TERMS_TOOL: McpTool = Object.freeze({
  name: PROPOSE_SEARCH_TERMS,
  description:
    "Propose Google searches to track weekly for one asset, when a decision depends on how they rank over time. This files a request with its estimated weekly and monthly cost; the owner accepts or declines it on the asset's Settings tab, and nothing is collected or billed until then. "
    + `The estimate covers the terms; an asset's first tracked term also starts its monthly keyword ideas report, about $${KEYWORD_IDEAS_REPORT_USD}. `
    + "Call search_terms first for what is tracked, what is waiting and the room left. A term already tracked or waiting is left out and named in the answer.",
  inputSchema: Object.freeze({
    type: 'object',
    properties: {
      asset: { type: 'string', description: 'Asset id, e.g. example.com' },
      terms: { type: 'array', minItems: 1, maxItems: SERP_PANEL_QUERY_LIMIT,
        items: { type: 'string', maxLength: SEARCH_TERM_MAX_LENGTH }, description: 'The searches, verbatim as a searcher types them.' },
      reason: { type: 'string', maxLength: SEARCH_TERM_REASON_MAX_LENGTH, description: 'The decision the rankings would inform, in a sentence or two.' },
      until: { type: 'string', description: 'The last day to track them, YYYY-MM-DD. Omit to track them until the owner removes them.' },
    },
    required: ['asset', 'terms', 'reason'],
    additionalProperties: false,
  }),
  annotations: Object.freeze({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }),
});
