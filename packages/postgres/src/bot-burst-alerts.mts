// Keeps a site's alerts about bots in step with its newest report and with what
// people said about it. Two writers call it, each once its own write is stored,
// so a fault in here loses neither a report nor an answer: the one that stores a
// new report, and the Tower, after it kept or removed an answer. The next of them
// settles what one could not. What changes is decided in
// `@noticeos/contract/bot-alert`; this module reads and writes.
// `workers/ingest/src/alert-store.ts` describes the tables.

import { BOT_BURST_RULE_ID, botAlertWords, planBotAlerts, readBotAlertFacts, type BotAlertFacts, type StoredBotAlert } from '@noticeos/contract/bot-alert';
import { botAnswerKey, botAnsweredRow, botCorrections, botDecisionId, botDecisionKey, botMarkNote, type BotAnswerOutdated } from '@noticeos/contract/bot-corrections';
import { botAnswer, readBotReport, replacedBotAnswers, type BotCorrection, type BotReport } from '@noticeos/contract/bot-detector';
import type { Transaction } from './store.mts';

/** Alerts read back, the open ones first. More than a site gets in a year. */
const ALERTS_READ = 100;

interface StoredRow extends Record<string, unknown> { flag_id: bigint; is_open: boolean; inputs: string | null }

/** An alert as stored: its facts, and the figures every rule keeps. */
interface Kept extends StoredBotAlert<bigint> { inputs: Record<string, unknown> }

async function newestReport(tx: Transaction, asset: string): Promise<{ id: string; at: string; report: BotReport | null } | null> {
  const [row] = await tx.query<{ id: string; at: string; report: string | null }>(
    `SELECT snapshot_id AS id, generated_at AS at, (payload -> 'botDetector')::text AS report FROM noticeos.asset_insight_snapshots
      WHERE asset_id = $1 ORDER BY generated_at DESC, created_at DESC, snapshot_id DESC LIMIT 1`, [asset]);
  return row ? { id: row.id, at: new Date(row.at).toISOString(), report: readBotReport(row.report) } : null;
}

async function reportById(tx: Transaction, asset: string, id: string): Promise<BotReport | null> {
  const [row] = await tx.query<{ report: string | null }>(
    `SELECT (payload -> 'botDetector')::text AS report FROM noticeos.asset_insight_snapshots
      WHERE asset_id = $1 AND snapshot_id = $2`, [asset, id]);
  return readBotReport(row?.report);
}

async function corrections(tx: Transaction, asset: string): Promise<BotCorrection[]> {
  return botCorrections(await tx.query<{ kind: string; key: string; status: string; note: string | null; updatedAt: string }>(
    `SELECT kind, item_key AS key, status, note, updated_at AS "updatedAt" FROM noticeos.item_dispositions
      WHERE asset_id = $1 AND kind = 'finding' AND status IN ('marked', 'dismissed')`, [asset]));
}

/**
 * What to keep with an answer that a person gives now: how the group or crowd
 * looked in the report `seen`, which their page showed. Later reports are compared
 * with it, so the answer is not used for other visits. `replaced` has the keys of
 * earlier answers that say nothing any more beside another one. This answer is not
 * counted there, so that taking it back restores what was there before. Or why the
 * answer must not be kept: the person saw something that the newest report no longer
 * has.
 */
export async function botDecisionNote(tx: Transaction, asset: string, key: string, verdict: BotCorrection['verdict'], seen: string): Promise<{ note: string; replaced: string[] } | { refused: BotAnswerOutdated | 'unknown' }> {
  const id = botDecisionId(key);
  const row = botAnsweredRow(id);
  // A key without this report could take the place of an earlier answer.
  if (key !== botAnswerKey(row, seen)) return { refused: 'unknown' };
  const newest = await newestReport(tx, asset);
  const shown = newest?.id === seen ? newest.report : await reportById(tx, asset, seen);
  if (!shown) return { refused: 'report-not-found' };
  if (!newest?.report || newest.report.state === 'failed') return { refused: 'check-failed' };
  const answer = botAnswer(shown, newest.report, row, verdict);
  if ('refused' in answer) return answer;
  const others = (await corrections(tx, asset)).filter((correction) => correction.id !== id);
  return { note: botMarkNote(answer.mark), replaced: replacedBotAnswers(newest.report, others).map(botDecisionKey) };
}

async function storedAlerts(tx: Transaction, asset: string): Promise<Kept[]> {
  // Held first, so a person's Resolve lands before this reads or after it writes.
  await tx.query(
    `SELECT flag_id FROM noticeos.flags WHERE asset_id = $1 AND rule_id = $2 AND resolved_at IS NULL
      ORDER BY flag_id FOR NO KEY UPDATE`, [asset, BOT_BURST_RULE_ID]);
  const rows = await tx.query<StoredRow>(
    `SELECT flag_id, resolved_at IS NULL AS is_open, rule_inputs::text AS inputs FROM noticeos.current_flags
      WHERE asset_id = $1 AND rule_id = $2 ORDER BY resolved_at IS NULL DESC, fired_at DESC, flag_id DESC LIMIT $3`,
    [asset, BOT_BURST_RULE_ID, ALERTS_READ]);
  return rows.flatMap((row): Kept[] => {
    const inputs: unknown = JSON.parse(row.inputs ?? 'null');
    const facts = readBotAlertFacts(inputs);
    return facts ? [{ id: row.flag_id, open: row.is_open, facts, inputs: inputs as Record<string, unknown> }] : [];
  });
}

/** The same facts, whatever order the store kept their names in. */
function isUnchanged(before: BotAlertFacts, after: BotAlertFacts): boolean {
  const inOrder = (facts: BotAlertFacts) => JSON.stringify([
    facts.from, facts.to, facts.bots, facts.visits, facts.peak, facts.others, facts.groups.map((group) => [group.id, group.name]),
    facts.certainty, facts.why, facts.counting, facts.leftOut, facts.people, facts.canBePeople, facts.ended,
  ]);
  return inOrder(before) === inOrder(after);
}

function said(facts: BotAlertFacts): string {
  const { headline, hint } = botAlertWords(facts);
  return `${headline}. ${hint}`;
}

/**
 * Raise, update, close or reopen the site's alerts about bots. `analyzed` is
 * true when a report was published: only a report that the alert has not been
 * checked with confirms that a burst is still there, as of the time it was made.
 * One that is published again, and a correction, read the report that was there
 * already.
 */
export async function settleBotBurstAlerts(tx: Transaction, asset: string, at: string, analyzed: boolean): Promise<void> {
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`noticeos.alert:${tx.workspaceId}:${asset}:${BOT_BURST_RULE_ID}`]);
  const [site] = await tx.query<{ status: string }>('SELECT status FROM noticeos.assets WHERE asset_id = $1 FOR SHARE', [asset]);
  if (!site || site.status === 'retired') return;
  const newest = await newestReport(tx, asset);
  if (!newest?.report) return;
  const { id: analysis, report } = newest;
  /** The burst was seen when the report was made, however late it is read. The
   * clock of its writer can be ahead, and a check is never older than what it
   * checked. */
  const seenBy = (earlier: unknown) => {
    const lastObservedAt = typeof earlier === 'string' && earlier > newest.at ? earlier : newest.at;
    return { lastObservedAt, evaluatedAt: at > lastObservedAt ? at : lastObservedAt, analysis };
  };
  const stored = await storedAlerts(tx, asset);
  for (const change of planBotAlerts(report, await corrections(tx, asset), stored, at.slice(0, 10))) {
    if (change.change === 'raise') {
      await tx.execute(
        `INSERT INTO noticeos.flags (workspace_id, asset_id, fired_at, severity, kind, message, rule_id, rule_inputs)
         VALUES ($1::uuid, $2, $3::timestamptz, 'warn', 'anomaly', $4, $5, $6::jsonb)`,
        [tx.workspaceId, asset, at, said(change.facts), BOT_BURST_RULE_ID, JSON.stringify({ ...seenBy(null), ...change.facts })]);
      continue;
    }
    const before = stored.find((alert) => alert.id === change.id);
    const last = before?.inputs ?? {};
    const confirms = analyzed && last.analysis !== analysis && (change.change === 'reopen' || (change.change === 'update' && before?.open === true));
    if (before && !confirms && change.change === 'update' && isUnchanged(before.facts, change.facts)) continue;
    const checked = confirms ? seenBy(last.lastObservedAt)
      : { lastObservedAt: last.lastObservedAt ?? null, evaluatedAt: last.evaluatedAt ?? null, analysis: last.analysis ?? null };
    // The newest reading is the one that shows, so none may be older than the last.
    await tx.execute(
      `INSERT INTO noticeos.flag_evidence (workspace_id, flag_id, observed_at, severity, message, rule_inputs)
       SELECT $1::uuid, $2::bigint, greatest($3::timestamptz, max(observed_at) + interval '1 millisecond'), 'warn', $4, $5::jsonb
         FROM noticeos.flag_evidence WHERE flag_id = $2::bigint`,
      [tx.workspaceId, change.id, at, said(change.facts), JSON.stringify({ ...checked, ...change.facts })]);
    if (change.change !== 'update') {
      await tx.execute('UPDATE noticeos.flags SET resolved_at = $2::timestamptz WHERE flag_id = $1::bigint', [change.id, change.change === 'close' ? at : null]);
    }
  }
}
