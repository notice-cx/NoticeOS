// Where a person's word about a group or a crowd is kept: as the decision on a
// finding with this key. No other module is loaded, so a page can tell such a
// decision apart without the arithmetic of `bot-detector.mts`.

import type { BotCorrection, BotMark } from './bot-detector.mts';

const PREFIX = 'bot-detector:';

export const botDecisionKey = (id: string): string => `${PREFIX}${id}`;

export const isBotDecisionKey = (key: string): boolean => key.startsWith(PREFIX);

/** The group or crowd a decision is about. */
export const botDecisionId = (key: string): string => key.slice(PREFIX.length);

const MARK = 'seen as ';

/** The note that goes with a person's answer: what the group or crowd looked like
 * then. Only the server writes it, from its own newest report. */
export const botMarkNote = (mark: BotMark): string => `${MARK}${JSON.stringify(mark)}`;

function readMark(note: string | null | undefined): BotMark | null {
  if (!note?.startsWith(MARK)) return null;
  try {
    const mark = JSON.parse(note.slice(MARK.length)) as Partial<BotMark> | null;
    if (typeof mark?.from !== 'string' || typeof mark.to !== 'string' || typeof mark.busiest !== 'number') return null;
    const { from, to, busiest, engaged = null, version = null, spread = null } = mark;
    return { from, to, busiest, engaged, version, spread };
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
