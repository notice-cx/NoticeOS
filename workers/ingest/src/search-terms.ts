// Filing a proposal to track search terms: the one settings write an agent can
// make. The caller sends terms, a reason and an optional end date; the change
// it becomes is built here, so no caller of this door can name a settings
// pointer, and what it files tracks nothing until a person who can edit
// settings accepts it.

import {
  OS_TIME_ZONE,
  SEARCH_TERMS_FILE,
  planSearchTermProposal,
  proposeSearchTermsOp,
  savedOsTimeZone,
  searchTermCost,
  type ProposeSearchTermsResult,
  type SearchTermRequest,
} from '@noticeos/contract';
import type { Transaction } from '@noticeos/postgres';
import { agentWorkPausedForWrite } from '../../../apps/tower/worker/agent-run-control.js';
import { applyConfigOps, getConfigDocuments } from './config-store.js';
import { dataForSeoCandidates } from './dataforseo-dumps.js';
import { dateInTimeZone } from './time-zone.js';

/** Another settings save can land between the read and the write. */
const ATTEMPTS = 3;
class AgentWorkPaused extends Error {}

export async function proposeSearchTerms(
  env: IngestEnv,
  request: SearchTermRequest,
  by: { actor: string; note?: string; /** The caller is an agent, whose work a person can pause. */ agent?: boolean },
  nowMs: number = Date.now(),
): Promise<ProposeSearchTermsResult> {
  // The assets the collector asks for: the System and archived ones have no
  // tracked terms.
  if ((await dataForSeoCandidates(env.STORE, request.asset)).length === 0) {
    return { ok: false, error: 'unknown_asset', detail: `Search results are not collected for ${request.asset}: it is unknown, not launched, or has no domain`, skipped: [] };
  }
  const now = new Date(nowMs).toISOString();
  const guard = async (tx: Transaction) => {
    if (by.agent && await agentWorkPausedForWrite(tx, request.asset)) throw new AgentWorkPaused();
  };
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const [terms, constants] = await getConfigDocuments(env, [SEARCH_TERMS_FILE, 'config/constants.json'], { fresh: true });
    const today = dateInTimeZone(nowMs, savedOsTimeZone(constants?.body, OS_TIME_ZONE));
    const plan = planSearchTermProposal(terms?.body, request, { today, now });
    if (!plan.ok) return { ok: false, error: 'invalid_proposal', detail: plan.detail, skipped: plan.skipped };
    const id = crypto.randomUUID();
    const result = await applyConfigOps(env, {
      ops: [proposeSearchTermsOp(terms?.body, id, plan.proposal)],
      actor: by.actor,
      slug: 'propose-search-terms',
      reason: by.note ?? null,
      // The plan holds only against the document it was made from.
      expectVersions: { [SEARCH_TERMS_FILE]: terms?.version ?? 0 },
    }, nowMs, guard).catch((error: unknown) => {
      if (error instanceof AgentWorkPaused) return null;
      throw error;
    });
    if (!result) return { ok: false, error: 'agent_work_paused', detail: 'agent_work_paused: a person paused agent work here. Stop until they resume it', skipped: [] };
    if (result.ok) {
      return { ok: true, proposal: { id, ...plan.proposal }, estimatedCost: searchTermCost(plan.proposal.terms.length), skipped: plan.skipped };
    }
    if (result.error !== 'version_mismatch' && result.error !== 'expect_mismatch') {
      return { ok: false, error: 'invalid_proposal', detail: result.detail, skipped: plan.skipped };
    }
  }
  return { ok: false, error: 'conflict', detail: 'Settings kept being saved at the same moment; try again', skipped: [] };
}
