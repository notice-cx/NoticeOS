// The alert statements the lanes share. `noticeos.flags` holds each firing as
// first raised, `noticeos.flag_evidence` each later reading of a condition
// still open, and `noticeos.current_flags` shows every alert as its newest
// reading states it; a firing's message, inputs and severity are never
// rewritten, so a lane that finds its condition still open appends a reading.
// One open alert per condition: a lane reads, decides and writes inside one
// transaction that holds the condition (`holdCondition`), so two runs can
// never both find nothing open and raise two.

import type { Transaction } from '@noticeos/postgres';

/** Stored re-evaluation and new reports serialize their count-alert changes. */
export function holdCountAlerts(tx: Transaction, asset: string): Promise<void> {
  return holdCondition(tx, asset, 'business-count-alerts');
}

/** Hold one condition — a site and a rule, optionally narrowed to one metric — until the transaction ends. */
export async function holdCondition(
  tx: Transaction,
  asset: string,
  ruleId: string,
  metric?: string | null,
): Promise<void> {
  const key = metric === undefined
    ? `noticeos.alert:${tx.workspaceId}:${asset}:${ruleId}`
    : `noticeos.alert:${tx.workspaceId}:${asset}:${ruleId}:${metric ?? ''}`;
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
}

/** The open alert of a condition, as its newest reading states it. */
export interface OpenAlert {
  flagId: bigint;
  /** Its inputs as JSON text, or null. */
  ruleInputs: string | null;
}

/**
 * The condition's open alert, the oldest, or null. Open is `resolved_at IS
 * NULL`: an acknowledged or parked alert is still the condition's record.
 */
export async function readOpenAlert(
  tx: Transaction,
  asset: string,
  ruleId: string,
  metric?: string | null,
): Promise<OpenAlert | null> {
  const params: (string | null)[] = [asset, ruleId];
  const metricClause = metric === undefined ? '' : (params.push(metric), ' AND metric IS NOT DISTINCT FROM $3');
  const [row] = await tx.query<{ flag_id: bigint; rule_inputs: string | null }>(
    `SELECT flag_id, rule_inputs::text AS rule_inputs
       FROM noticeos.current_flags
      WHERE asset_id = $1 AND rule_id = $2${metricClause} AND resolved_at IS NULL
      ORDER BY fired_at, flag_id
      LIMIT 1`,
    params,
  );
  return row === undefined ? null : { flagId: row.flag_id, ruleInputs: row.rule_inputs };
}

/**
 * Hold a condition's open alerts until the transaction ends, so an operator's
 * action on one waits for it: an alert read as open after this stays open. An
 * action already on its way is waited for first. Called under `holdCondition`.
 */
export async function holdOpenAlerts(
  tx: Transaction,
  asset: string,
  ruleId: string,
  metric?: string | null,
): Promise<void> {
  const params: (string | null)[] = [asset, ruleId];
  const metricClause = metric === undefined ? '' : (params.push(metric), ' AND metric IS NOT DISTINCT FROM $3');
  await tx.query(
    `SELECT flag_id FROM noticeos.flags
      WHERE asset_id = $1 AND rule_id = $2${metricClause} AND resolved_at IS NULL AND replaced_by_pulse_id IS NULL
      ORDER BY flag_id
      FOR NO KEY UPDATE`,
    params,
  );
}

/** One new firing. */
export interface NewAlert {
  asset: string;
  firedAt: string;
  severity: string;
  kind: string;
  metric: string | null;
  message: string | null;
  ruleId: string;
  /** JSON text, or null. */
  ruleInputs: string | null;
}

/**
 * Raise the condition's alert unless one is already open; the flag id, or
 * null when one was open. Called under `holdCondition`.
 */
export async function raiseAlertUnlessOpen(
  tx: Transaction,
  alert: NewAlert,
  matchMetric = false,
): Promise<bigint | null> {
  const metricClause = matchMetric ? ' AND metric IS NOT DISTINCT FROM $6' : '';
  const [row] = await tx.query<{ flag_id: bigint }>(
    `INSERT INTO noticeos.flags (workspace_id, asset_id, fired_at, severity, kind, metric, message, rule_id, rule_inputs)
     SELECT $1::uuid, $2, $3::timestamptz, $4, $5, $6, $7, $8, $9::jsonb
      WHERE NOT EXISTS (
        SELECT 1 FROM noticeos.flags
         WHERE asset_id = $2 AND rule_id = $8${metricClause} AND resolved_at IS NULL AND replaced_by_pulse_id IS NULL
      )
     RETURNING flag_id`,
    [tx.workspaceId, alert.asset, alert.firedAt, alert.severity, alert.kind, alert.metric, alert.message, alert.ruleId, alert.ruleInputs],
  );
  return row?.flag_id ?? null;
}

/** One reading of a condition. */
export interface Reading {
  /** The reading's instant, or null for the store's own clock: a lane whose
   * readings two runs can take at one instant (the internet check, which every
   * collector consults) is stamped by the store, one instant per reading. */
  observedAt: string | null;
  severity: string;
  message: string | null;
  /** JSON text, or null. */
  ruleInputs: string | null;
}

/**
 * Append a reading to every open alert of a condition and say how many it
 * reached. A second reading at an instant an alert already holds is kept once.
 */
export async function appendReadingToOpen(
  tx: Transaction,
  asset: string,
  ruleId: string,
  reading: Reading,
  metric?: string | null,
): Promise<number> {
  const params: (string | null)[] = [asset, ruleId, reading.observedAt, reading.severity, reading.message, reading.ruleInputs];
  const metricClause = metric === undefined ? '' : (params.push(metric), ' AND metric IS NOT DISTINCT FROM $7');
  const [row] = await tx.query<{ reached: number }>(
    `WITH open AS (
       SELECT workspace_id, flag_id FROM noticeos.flags
        WHERE asset_id = $1 AND rule_id = $2${metricClause} AND resolved_at IS NULL AND replaced_by_pulse_id IS NULL
     ), kept AS (
       INSERT INTO noticeos.flag_evidence (workspace_id, flag_id, observed_at, severity, message, rule_inputs)
       SELECT workspace_id, flag_id, coalesce($3::timestamptz, clock_timestamp()), $4, $5, $6::jsonb FROM open
       ON CONFLICT DO NOTHING
       RETURNING 1
     )
     SELECT (SELECT count(*) FROM open)::int AS reached`,
    params,
  );
  return row?.reached ?? 0;
}

/** Append a reading to these alerts; a second reading at an instant an alert
 * already holds is kept once. */
export async function appendReading(tx: Transaction, flagIds: readonly bigint[], reading: Reading): Promise<void> {
  if (flagIds.length === 0) return;
  await tx.execute(
    `INSERT INTO noticeos.flag_evidence (workspace_id, flag_id, observed_at, severity, message, rule_inputs)
     SELECT $1::uuid, flag_id, coalesce($3::timestamptz, clock_timestamp()), $4, $5, $6::jsonb FROM unnest($2::bigint[]) AS f(flag_id)
     ON CONFLICT DO NOTHING`,
    [tx.workspaceId, flagIds, reading.observedAt, reading.severity, reading.message, reading.ruleInputs],
  );
}

/**
 * Which instants of an open alert a recovery at `at` must not be older than:
 * its onset, or its onset and every reading. Only an instant the run itself
 * set is on the same clock as `at`: a reading's own date when the run dated it,
 * else the input named by `runInstant`, because the store dated the reading.
 */
export type RecoveryNotBefore = 'onset' | 'every-reading' | { runInstant: string };

/**
 * Resolve a condition's open alerts at `at`; how many. With `notBefore`, an
 * alert raised after `at`, or holding a reading after it, stays open: a run
 * that started before the failure cannot report its recovery.
 */
export async function resolveOpen(
  tx: Transaction,
  asset: string,
  ruleId: string,
  at: string,
  metric?: string | null,
  notBefore?: RecoveryNotBefore,
): Promise<number> {
  const params: (string | null)[] = [at, asset, ruleId];
  const metricClause = metric === undefined ? '' : (params.push(metric), ' AND metric IS NOT DISTINCT FROM $4');
  const readAt = typeof notBefore === 'object'
    ? `(e.rule_inputs ->> $${params.push(notBefore.runInstant)}::text)::timestamptz`
    : 'e.observed_at';
  const orderClause = notBefore === undefined ? '' : ' AND f.fired_at <= $1::timestamptz' + (notBefore === 'onset' ? '' : `
        AND NOT EXISTS (SELECT 1 FROM noticeos.flag_evidence e
                         WHERE e.workspace_id = f.workspace_id AND e.flag_id = f.flag_id AND ${readAt} > $1::timestamptz)`);
  return tx.execute(
    `UPDATE noticeos.flags AS f SET resolved_at = $1::timestamptz
      WHERE asset_id = $2 AND rule_id = $3${metricClause} AND resolved_at IS NULL AND replaced_by_pulse_id IS NULL${orderClause}`,
    params,
  );
}
