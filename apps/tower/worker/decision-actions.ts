// The operator's dismissal or acceptance of one item on a site's page
// (`noticeos.item_dispositions`): display state, keyed by the item's own text
// key, never joined to anything.

import { botDecisionKey, isBotDecisionKey, type BotAnswerOutdated } from "@noticeos/contract/bot-corrections";
import { javascriptInstant, type Transaction, type WorkspaceStore } from "@noticeos/postgres";
import { botDecisionNote, settleBotBurstAlerts } from "@noticeos/postgres/bot-burst-alerts";
import { recordMutation, type MutationActor } from "@noticeos/postgres/mutation-audit";
import type {
  AssetDecision,
  DecisionKind,
  DecisionStatus,
} from "../shared/asset-detail";

export const DECISION_KINDS: readonly DecisionKind[] = ["query", "finding"];
/** The whole write vocabulary, and the whole read vocabulary. */
export const DECISION_STATUSES: readonly DecisionStatus[] = [
  "marked",
  "dismissed",
];

/** The column's CHECK bounds, mirrored so the route rejects an over-long key
 * with a validation error rather than a 500 from the constraint. */
export const DECISION_KEY_MAX = 512;
export const DECISION_NOTE_MAX = 2000;

export interface DecisionInput {
  kind: DecisionKind;
  key: string;
  status: DecisionStatus;
  note?: string | null;
  /** For an answer about a bot: the stored report that the page showed. */
  report?: string | null;
}

/** An answer about a bot that was not stored. `unknown`: the report that the page
 * showed has no such group or crowd. */
export interface RefusedDecision {
  refused: BotAnswerOutdated | "unknown";
}

export function isDecisionKind(value: unknown): value is DecisionKind {
  return DECISION_KINDS.includes(value as DecisionKind);
}

export function isDecisionStatus(value: unknown): value is DecisionStatus {
  return DECISION_STATUSES.includes(value as DecisionStatus);
}

/** One stored disposition as the store returns it: instants in its form. */
type DispositionRow = {
  kind: DecisionKind;
  key: string;
  status: DecisionStatus;
  decidedAt: string;
  updatedAt: string;
  note: string | null;
};

/** The columns every read returns, in the contract's names. */
const DISPOSITION_COLUMNS = `kind, item_key AS "key", status, decided_at AS "decidedAt", updated_at AS "updatedAt", note`;

export const isAboutBots = ({ kind, key }: { kind: DecisionKind; key: string }): boolean => kind === "finding" && isBotDecisionKey(key);

/** Set and clear wait for each other, including for a row that is not there yet. An
 * answer about a bot can remove earlier ones, so all of a site's wait together. */
const lockName = (tx: Transaction, asset: string, kind: DecisionKind, key: string): string =>
  `noticeos.decision:${tx.workspaceId}:${JSON.stringify([asset, kind, isAboutBots({ kind, key }) ? botDecisionKey("") : key])}`;

function asDecision({ note, ...row }: DispositionRow): AssetDecision {
  return {
    ...row, decidedAt: javascriptInstant(row.decidedAt), updatedAt: javascriptInstant(row.updatedAt),
    ...(isAboutBots(row) ? { note } : {}),
  };
}

/** What a person says about a bot also decides its alert. Their word is stored by
 * then, and a fault here must not take it back: the next report, or the next
 * answer, settles the alert. */
async function settleAlerts(store: WorkspaceStore, asset: string, decision: { kind: DecisionKind; key: string }, nowIso: string): Promise<void> {
  if (!isAboutBots(decision)) return;
  try {
    await store.write((tx) => settleBotBurstAlerts(tx, asset, nowIso, false));
  } catch (error) {
    console.error(JSON.stringify({ event: "bot_alerts_failed", asset, error: error instanceof Error ? error.name : "unknown" }));
  }
}

/**
 * Record what the operator decided about one query or one finding.
 *
 * The write is an UPSERT on the (asset, kind, key) grain, and it is honest
 * about time: `decided_at` keeps the FIRST judgement, while `updated_at` moves
 * only when the status or note actually changes — so repeating a decision is
 * idempotent rather than a fresh event. Nothing here touches the evidence the
 * decision was made about.
 *
 * An answer about a bot keeps what the group looked like in the report that the
 * person saw, as this Worker reads it and not as the browser says. It is refused
 * when the newest report shows something else. Its key names that report, so an
 * answer about the same group on an earlier one stays (`botAnswerKey`).
 */
export async function recordDecision(
  store: WorkspaceStore,
  asset: string,
  { kind, key, status, note: given = null, report = null }: DecisionInput,
  nowIso: string,
  actor: MutationActor | null = null,
): Promise<AssetDecision | RefusedDecision | null> {
  const row = await store.write(async (tx): Promise<DispositionRow | RefusedDecision | undefined> => {
    // Concurrent identical decisions retain one event and their first time.
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [lockName(tx, asset, kind, key)]);
    const answer = isAboutBots({ kind, key }) ? await botDecisionNote(tx, asset, key, status === "marked" ? "bot" : "people", report ?? "") : { note: given, replaced: [] };
    if ("refused" in answer) return answer;
    const { note, replaced } = answer;
    if (replaced.length > 0) {
      await tx.execute("DELETE FROM noticeos.item_dispositions WHERE asset_id = $1 AND kind = $2 AND item_key = ANY($3::text[])", [asset, kind, replaced]);
    }
    const [prior] = await tx.query<{ status: DecisionStatus; note: string | null }>(
      `SELECT status, note FROM noticeos.item_dispositions
        WHERE asset_id = $1 AND kind = $2 AND item_key = $3 FOR UPDATE`, [asset, kind, key],
    );
    const [written] = await tx.query<DispositionRow>(
      `INSERT INTO noticeos.item_dispositions AS d
              (workspace_id, asset_id, kind, item_key, status, decided_at, updated_at, note)
            VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $6::timestamptz, $7)
       ON CONFLICT (workspace_id, asset_id, kind, item_key) DO UPDATE
            SET status = excluded.status,
                note = excluded.note,
                updated_at = CASE
                  WHEN d.status = excluded.status
                   AND d.note IS NOT DISTINCT FROM excluded.note
                  THEN d.updated_at
                  ELSE excluded.updated_at
                END
         RETURNING ${DISPOSITION_COLUMNS}`,
      [tx.workspaceId, asset, kind, key, status, nowIso, note],
    );
    if (written && (!prior || prior.status !== status || prior.note !== note)) {
      await recordMutation(tx, actor, { event: 'decision.set', assetId: asset,
        subject: { kind, key, status } });
    }
    return written;
  });
  if (!row || "refused" in row) return row ?? null;
  await settleAlerts(store, asset, { kind, key }, nowIso);
  return asDecision(row);
}

/**
 * Clear one decision — the findings "Restore". The row is deleted rather than
 * given an `open` status, because absence is what "untouched" means here.
 * Clearing something already untouched is a no-op success, never an error: the
 * operator asked for a state, and that state is what they get.
 */
export async function clearDecision(
  store: WorkspaceStore,
  asset: string,
  kind: DecisionKind,
  key: string,
  nowIso: string,
  actor: MutationActor | null = null,
): Promise<{ removed: boolean }> {
  const removed = await store.write(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [lockName(tx, asset, kind, key)]);
    const count = await tx.execute(
      `DELETE FROM noticeos.item_dispositions
        WHERE asset_id = $1 AND kind = $2 AND item_key = $3`,
      [asset, kind, key],
    );
    if (count > 0) {
      await recordMutation(tx, actor, { event: 'decision.clear', assetId: asset,
        subject: { kind, key } });
    }
    return count;
  });
  await settleAlerts(store, asset, { kind, key }, nowIso);
  return { removed: removed > 0 };
}

/**
 * Every decision recorded for one asset, newest activity first, filtered to
 * `DECISION_STATUSES` so the read is the vocabulary the route accepts. Ties:
 * the key byte by byte, then the order the rows were written.
 */
export async function loadDecisions(
  store: WorkspaceStore,
  asset: string,
): Promise<AssetDecision[]> {
  const rows = await store.read((tx) =>
    tx.query<DispositionRow>(
      `SELECT ${DISPOSITION_COLUMNS}
         FROM noticeos.item_dispositions
        WHERE asset_id = $1
          AND status = ANY($2::text[])
        ORDER BY updated_at DESC, item_key COLLATE "C", disposition_id`,
      [asset, [...DECISION_STATUSES]],
    ),
  );
  return rows.map(asDecision);
}
