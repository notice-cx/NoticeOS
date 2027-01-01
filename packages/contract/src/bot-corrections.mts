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

/** In `BotMark.beside`: every other row of that report. */
export const ANY_ROW = '*';

/** The store keeps no longer note (`noticeos.item_dispositions`). */
const NOTE_LENGTH = 2000;

/** The visits of each day in base 36, and nothing for a day without any. A report
 * reads up to 400 days, and as dates they would not fit into a note. */
const writeShown = (shown: number[]): string => shown.map((visits) => (visits === 0 ? '' : visits.toString(36))).join();

function readShown(text: unknown, to: string): number[] | null {
  const isDay = /^\d{4}-\d{2}-\d{2}$/.test(to) && !Number.isNaN(Date.parse(`${to}T00:00:00Z`));
  if (!isDay || typeof text !== 'string' || text.length > NOTE_LENGTH || !/^[0-9a-z]{0,8}(,[0-9a-z]{0,8})*$/.test(text)) return null;
  return text.split(',').map((visits) => (visits === '' ? 0 : Number.parseInt(visits, 36)));
}

/** Tells a whole note from a damaged one, which could make an answer cover more than
 * it was given for. It keeps nobody out who writes to the store on purpose. */
function checkOf(looks: object): string {
  let check = 0x811c9dc5;
  for (const sign of JSON.stringify(looks)) check = Math.imul(check ^ (sign.codePointAt(0) ?? 0), 0x01000193);
  return (check >>> 0).toString(36);
}

/** The note that goes with a person's answer: what the group or crowd looked like
 * to them. Only the server writes it, from the stored report that the page showed.
 * What does not fit makes the answer cover less, and never more: it loses the
 * oldest days, and with too many rows beside it, it moves to no other row. */
export function botMarkNote({ shown, beside, ...looks }: BotMark): string {
  const write = (others: string[] | undefined, days: number[]) => {
    const kept = { ...looks, ...(others ? { beside: others } : {}), ...(shown ? { shown: writeShown(days) } : {}) };
    return `${MARK}${JSON.stringify({ ...kept, check: checkOf(kept) })}`;
  };
  const others = write(beside, []).length > NOTE_LENGTH ? [ANY_ROW] : beside;
  const days = [...(shown ?? [])];
  while (days.length > 0 && write(others, days).length > NOTE_LENGTH) days.shift();
  return write(others, days);
}

function readMark(note: string | null | undefined): BotMark | null {
  if (!note?.startsWith(MARK)) return null;
  try {
    const { check, ...mark } = JSON.parse(note.slice(MARK.length)) as Partial<Omit<BotMark, 'shown'>> & { shown?: unknown; check?: unknown };
    if (check !== checkOf(mark) || typeof mark.from !== 'string' || typeof mark.to !== 'string' || typeof mark.busiest !== 'number') return null;
    const { from, to, busiest, engaged = null, version = null, spread = null, beside, stood } = mark;
    const shown = mark.shown === undefined ? undefined : readShown(mark.shown, to);
    if (shown === null) return null;
    return { from, to, busiest, engaged, version, spread, ...(Array.isArray(beside) ? { beside } : {}), ...(typeof stood === 'string' ? { stood } : {}), ...(shown ? { shown } : {}) };
  } catch {
    return null;
  }
}

/** `marked` says it is a bot, `dismissed` that these are real people. A decision
 * without the field `note` is not saved yet, and one where it is null was saved
 * without saying what the person saw. */
export function botCorrections(decisions: readonly { kind: string; key: string; status: string; note?: string | null; updatedAt?: string }[]): BotCorrection[] {
  return decisions
    .filter((decision) => decision.kind === 'finding' && isBotDecisionKey(decision.key))
    .map(({ key, status, note, updatedAt }) => ({ id: botDecisionId(key), verdict: status === 'marked' ? 'bot' : 'people', ...(note === undefined ? {} : { mark: readMark(note) }), ...(updatedAt === undefined ? {} : { at: updatedAt }) }));
}
