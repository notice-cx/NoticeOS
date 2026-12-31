// Where a person's word about a group or a crowd is kept: as the decision on a
// finding with this key. No other module is loaded, so a page can tell such a
// decision apart without the arithmetic of `bot-detector.mts`.

import type { BotCorrection } from './bot-detector.mts';

const PREFIX = 'bot-detector:';

export const botDecisionKey = (id: string): string => `${PREFIX}${id}`;

export const isBotDecisionKey = (key: string): boolean => key.startsWith(PREFIX);

/** `marked` says it is a bot, `dismissed` that these are real people. */
export function botCorrections(decisions: readonly { kind: string; key: string; status: string }[]): BotCorrection[] {
  return decisions
    .filter((decision) => decision.kind === 'finding' && isBotDecisionKey(decision.key))
    .map((decision) => ({ id: decision.key.slice(PREFIX.length), verdict: decision.status === 'marked' ? 'bot' : 'people' }));
}
