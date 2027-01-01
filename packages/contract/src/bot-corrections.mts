// Where a person's word about a group or a crowd is kept: as the decision on a
// finding with this key. No other module is loaded, so a page can tell such a
// decision apart without the arithmetic of `bot-detector.mts`.

import type { BotCorrection, BotMark } from './bot-detector.mts';

const PREFIX = 'bot-detector:';

export const botDecisionKey = (id: string): string => `${PREFIX}${id}`;

export const isBotDecisionKey = (key: string): boolean => key.startsWith(PREFIX);

/** The group or crowd a decision is about. */
export const botDecisionId = (key: string): string => key.slice(PREFIX.length);

/**
 * Why an answer was not stored, when the page showed something else than the
 * newest report has. The page sends the id of the report it showed
 * (`report`, the `snapshot_id` of the stored analysis) with each answer.
 *   - `gone`: the newest report does not have the group or crowd any more.
 *   - `changed`: it has, and the visits look different now.
 *   - `report-not-found`: the site has no such report, or does not keep it any more.
 *   - `check-failed`: Bot Detector could not read the newest visits, so nothing is
 *     known about the group or crowd.
 */
export type BotAnswerOutdated = 'gone' | 'changed' | 'report-not-found' | 'check-failed';

/** The error code of such an answer, sent with status 409 and the reason. */
export const BOT_ANSWER_OUTDATED = 'bot_answer_outdated';

/** What the page shows then. Nothing was stored. */
export const BOT_ANSWER_OUTDATED_TEXT: Record<BotAnswerOutdated, string> = {
  gone: 'Your answer was not saved. The newest report does not have these visits any more. Reload the page to see it.',
  changed: 'Your answer was not saved. These visits look different in the newest report. Reload the page, look at them again, and then answer.',
  'report-not-found': 'Your answer was not saved. This page shows a report that Notice does not keep any more. Reload the page and look again.',
  'check-failed': 'Your answer was not saved. The newest check for bots failed, so Notice cannot tell whether these visits still look the same. Answer again after the next check.',
};

const MARK = 'seen as ';

/** The note that goes with a person's answer: what the group or crowd looked like
 * to them. Only the server writes it, from the stored report that the page showed. */
export const botMarkNote = (mark: BotMark): string => `${MARK}${JSON.stringify(mark)}`;

function readMark(note: string | null | undefined): BotMark | null {
  if (!note?.startsWith(MARK)) return null;
  try {
    const mark = JSON.parse(note.slice(MARK.length)) as Partial<BotMark> | null;
    if (typeof mark?.from !== 'string' || typeof mark.to !== 'string' || typeof mark.busiest !== 'number') return null;
    const { from, to, busiest, engaged = null, version = null, spread = null, beside } = mark;
    return { from, to, busiest, engaged, version, spread, ...(Array.isArray(beside) ? { beside } : {}) };
  } catch {
    return null;
  }
}

/** `marked` says it is a bot, `dismissed` that these are real people. */
export function botCorrections(decisions: readonly { kind: string; key: string; status: string; note?: string | null }[]): BotCorrection[] {
  return decisions
    .filter((decision) => decision.kind === 'finding' && isBotDecisionKey(decision.key))
    .map((decision) => ({ id: botDecisionId(decision.key), verdict: decision.status === 'marked' ? 'bot' : 'people', mark: readMark(decision.note) }));
}
