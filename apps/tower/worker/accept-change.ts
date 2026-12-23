import { intendedChange, pagePath } from "@noticeos/contract";
import type { WorkspaceStore } from "@noticeos/postgres";
import { recordMutation, type MutationActor } from "@noticeos/postgres/mutation-audit";
import { openFlagsSql } from "./flag-scope";

const PAGE_RULE = "hygiene-page-structure";
const DIRECTIVES_RULE = "hygiene-page-directives";

export interface AcceptedChange {
  id: number;
  asset: string;
  action: "accept";
  changedAt: string;
  /** Every alert this press closed, the pressed one included. */
  closed: number[];
}

interface UnresolvedAlert {
  flagId: bigint;
  id: number;
  ruleId: string;
  metric: string | null;
  firedAt: string;
  inputs: Record<string, unknown>;
  open: boolean;
}

/**
 * "This was intended": close an alert and make the change it reports normal
 * for later checks (`intendedChange`). Only this leaves the audit mark the
 * checks read; a Resolve accepts nothing.
 *
 * `shown` is the change on the screen that was pressed. When the alert has
 * taken a different reading since, nothing is written and the answer is
 * `changed`: a person accepts only what they saw. Null when the alert is not
 * open.
 *
 * A page hidden from search raises two alerts, its own and the crawler
 * directives alert of its site, and one press answers both.
 */
export async function acceptChange(
  store: WorkspaceStore,
  id: number,
  shown: string,
  nowIso: string,
  actor: MutationActor | null = null,
): Promise<AcceptedChange | "changed" | null> {
  return store.write(async (tx) => {
    const [target] = await tx.query<{ asset: string; ruleId: string }>(
      `SELECT asset_id AS asset, rule_id AS "ruleId" FROM noticeos.flags WHERE flag_number = $1`,
      [id],
    );
    if (!target) return null;
    const paired = target.ruleId === PAGE_RULE || target.ruleId === DIRECTIVES_RULE;
    const scope = [target.asset, paired ? [PAGE_RULE, DIRECTIVES_RULE] : [target.ruleId]];

    // A check appends its reading under this same row lock, so the reading
    // compared below is the one accepted. Locked in one order, so two
    // presses on a pair cannot each hold the row the other needs.
    await tx.query(
      `SELECT flag_id FROM noticeos.flags
        WHERE asset_id = $1 AND rule_id = ANY($2::text[]) AND resolved_at IS NULL AND replaced_by_pulse_id IS NULL
        ORDER BY flag_id
        FOR NO KEY UPDATE`,
      scope,
    );
    const rows = await tx.query<Omit<UnresolvedAlert, "inputs"> & { inputs: string | null }>(
      `SELECT flag_id AS "flagId", flag_number::int AS id, rule_id AS "ruleId", metric, fired_at AS "firedAt",
              rule_inputs::text AS inputs, (${openFlagsSql("", "$3::timestamptz")}) AS open
         FROM noticeos.current_flags
        WHERE asset_id = $1 AND rule_id = ANY($2::text[]) AND resolved_at IS NULL`,
      [...scope, nowIso],
    );
    const alerts = rows.map((row): UnresolvedAlert => ({ ...row, inputs: storedInputs(row.inputs) }));
    const pressed = alerts.find((alert) => alert.id === id);
    if (!pressed?.open) return null;
    const change = intendedChange(pressed.ruleId, pressed.inputs);
    if (change === null || change.shown !== shown) return "changed";

    const closing = [pressed];
    if (change.kind === "crawler-directives") {
      const paths = blockedPaths(pressed);
      closing.push(...alerts.filter((alert) => alert.ruleId === PAGE_RULE && alert.metric !== null
        && paths.has(alert.metric) && intendedChange(alert.ruleId, alert.inputs)?.kind === "page-hidden"));
    } else if (paired) {
      // It names every page closed to crawlers, so it closes with the last one
      // accepted. Until then the next check drops the accepted page from it.
      const directives = alerts.find((alert) => alert.ruleId === DIRECTIVES_RULE);
      const others = directives ? blockedPaths(directives) : null;
      if (directives && others?.delete(pressed.metric ?? "")) {
        const accepted = others.size === 0 ? [] : await tx.query<{ path: string }>(
          `SELECT DISTINCT f.metric AS path FROM noticeos.flags f
            WHERE f.asset_id = $1 AND f.rule_id = $2 AND f.metric = ANY($3::text[]) AND f.resolved_at >= $4::timestamptz
              AND EXISTS (SELECT 1 FROM noticeos.workspace_mutation_audit a
                           WHERE a.workspace_id = f.workspace_id AND a.asset_id = f.asset_id AND a.event = 'flag.resolve'
                             AND a.subject ->> 'flagNumber' = f.flag_number::text AND a.subject ->> 'accepted' = 'true')`,
          [target.asset, PAGE_RULE, [...others], directives.firedAt],
        );
        if (accepted.length === others.size) closing.push(directives);
      }
    }

    await tx.execute(
      `UPDATE noticeos.flags SET resolved_at = $1::timestamptz WHERE flag_id = ANY($2::bigint[])`,
      [nowIso, closing.map((alert) => alert.flagId)],
    );
    for (const alert of closing) {
      await recordMutation(tx, actor, { event: "flag.resolve", assetId: target.asset,
        subject: { flagNumber: alert.id, changedCount: 1, accepted: true } });
    }
    return { id, asset: target.asset, action: "accept", changedAt: nowIso, closed: closing.map((alert) => alert.id) };
  });
}

/** Stored inputs may be any JSON value; anything but an object reads as empty. */
function storedInputs(json: string | null): Record<string, unknown> {
  const value: unknown = json === null ? null : JSON.parse(json);
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function blockedPaths(alert: UnresolvedAlert): Set<string> {
  const urls = Array.isArray(alert.inputs.blocked_urls) ? alert.inputs.blocked_urls as unknown[] : [];
  return new Set(urls.filter((url): url is string => typeof url === "string").map(pagePath));
}
