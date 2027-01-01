// Where a person's word about a group or a crowd is kept: as the decision on a
// finding with such a key. No other module is loaded, so a page can tell such a
// decision apart without the arithmetic of `bot-detector.mts`.

import type { BotCorrection, BotMark } from './bot-detector.mts';

const PREFIX = 'bot-detector:';

export const botDecisionKey = (id: string): string => `${PREFIX}${id}`;

export const isBotDecisionKey = (key: string): boolean => key.startsWith(PREFIX);

/** What follows the prefix: the id of an answer, or of the group that a task is about. */
export const botDecisionId = (key: string): string => key.slice(PREFIX.length);

/**
 * The key of an answer about a group or a crowd, given on the report with the id
 * `report`. The next report can have some of the visits in another row. So an answer
 * about the same row on that report is kept beside this one and does not replace it:
 * it says nothing about the visits that are not in the row any more.
 */
export const botAnswerKey = (row: string, report: string): string => botDecisionKey(`@${botCode(report)}:${row}`);

/** The group or crowd that an answer is about, by the id of the answer. */
export const botAnsweredRow = (id: string): string => id.replace(/^@[0-9a-z]+:/, '');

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

/** The store keeps no longer note (`noticeos.item_dispositions`). */
const NOTE_LENGTH = 2000;

/** A short code for a name, the same in every report. */
export function botCode(name: string): string {
  let code = 0x811c9dc5;
  for (const sign of name) code = Math.imul(code ^ (sign.codePointAt(0) ?? 0), 0x01000193);
  return (code >>> 0).toString(36);
}

/** From so many days without visits on, they are written as one part, such as "*5". */
const RUN = 3;
/** No report has more days. */
const MOST_DAYS = 2000;

/** Visits of days that follow each other, in base 36, and nothing for a day without
 * any. A report reads up to 400 days, and as dates they would not fit into a note. */
export function writeBotSeries(visits: readonly number[]): string {
  const parts: string[] = [];
  let none = 0;
  const endRun = () => {
    if (none >= RUN) parts.push(`*${none.toString(36)}`);
    else for (let day = 0; day < none; day += 1) parts.push('');
    none = 0;
  };
  for (const count of visits) {
    if (count === 0) none += 1;
    else {
      endRun();
      parts.push(count.toString(36));
    }
  }
  endRun();
  return parts.join();
}

/** Null for a text that `writeBotSeries` does not write. */
export function readBotSeries(text: unknown): number[] | null {
  if (typeof text !== 'string' || !/^(?:\*?[0-9a-z]{1,8})?(?:,(?:\*?[0-9a-z]{1,8})?)*$/.test(text)) return null;
  const visits: number[] = [];
  for (const part of text.split(',')) {
    const count = part === '' ? 0 : Number.parseInt(part.replace('*', ''), 36);
    if (visits.length + (part.startsWith('*') ? count : 1) > MOST_DAYS) return null;
    if (part.startsWith('*')) visits.push(...new Array<number>(count).fill(0));
    else visits.push(count);
  }
  return visits;
}

type Coded = NonNullable<BotMark['kinds']>[number];

/** The note has codes, and so it names no page, source or device. */
function writeMark({ shown, rest, kinds, beside, near, ...looks }: BotMark): string {
  const each = (list: readonly Coded[] | undefined) => list?.map(({ code, shown: days }) => (days ? [code, writeBotSeries(days)] : [code]));
  const series = (days: number[] | undefined) => days && writeBotSeries(days);
  // Parsed again, so that it has no part without a value, like the one that is read.
  const kept = JSON.parse(JSON.stringify({ ...looks, shown: series(shown), rest: series(rest), kinds: each(kinds), near: each(near),
    beside: beside?.map(({ code, kind, shown: days }) => [code, writeBotSeries(days), kinds?.findIndex((one) => one.code === kind)]) })) as object;
  // Tells a whole note from a damaged one, which could make an answer cover more than
  // it was given for. It keeps nobody out who writes to the store on purpose.
  return `${MARK}${JSON.stringify({ ...kept, check: botCode(JSON.stringify(kept)) })}`;
}

/**
 * As much of a mark as the store can keep. What does not fit makes the answer cover
 * less, and never more. First it forgets the rows around it, so a visit that it loses
 * can be in any of them. Then the smallest kinds lose their numbers. They share what
 * the others leave of the row, so the answer does not follow them into another one.
 * Last go the oldest days.
 */
export function fitBotMark(whole: BotMark): BotMark {
  const mark = { ...whole };
  const isLong = () => writeMark(mark).length > NOTE_LENGTH;
  if (isLong()) delete mark.near;
  while (isLong()) {
    const { kinds = [], beside, shown = [], rest } = mark;
    const numbered = kinds.filter((kind) => kind.shown);
    if (numbered.length > 0) {
      const counted = new Set(numbered.slice(0, -1).map(({ code }) => code));
      mark.kinds = kinds.map((kind) => (counted.has(kind.code) ? kind : { code: kind.code }));
      // The number of a single one is still known.
      if (counted.size < kinds.length - 1) mark.beside = beside?.filter(({ kind }) => counted.has(kind));
      if (!mark.beside?.length) delete mark.beside;
    } else if (shown.length > 0) {
      // Every list ends on the last day.
      mark.shown = shown.slice(1);
      if (rest) mark.rest = rest.slice(1);
      if (beside) mark.beside = beside.map((row) => ({ ...row, shown: row.shown.slice(1) }));
    } else break;
  }
  return mark;
}

/** The note that goes with a person's answer: what the group or crowd looked like to
 * them. Only the server writes it, from the stored report that the page showed. */
export const botMarkNote = (mark: BotMark): string => writeMark(fitBotMark(mark));

function readList(value: unknown): Coded[] | null {
  if (!Array.isArray(value)) return null;
  const list = value.map((entry): Coded | null => {
    const [code, text] = Array.isArray(entry) ? entry as unknown[] : [];
    const shown = text === undefined ? undefined : readBotSeries(text);
    return typeof code !== 'string' || shown === null ? null : { code, ...(shown ? { shown } : {}) };
  });
  return list.includes(null) ? null : list as Coded[];
}

function readMark(note: string | null | undefined): BotMark | null {
  if (!note?.startsWith(MARK)) return null;
  try {
    const { check, ...kept } = JSON.parse(note.slice(MARK.length)) as Record<string, unknown>;
    const { from, to, busiest, engaged = null, version = null, spread = null, unnamed } = kept as Partial<BotMark>;
    const isDay = (value: unknown) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
    if (check !== botCode(JSON.stringify(kept)) || !isDay(from) || !isDay(to) || typeof busiest !== 'number') return null;
    const mark = { from, to, busiest, engaged, version, spread, ...(typeof unnamed === 'number' ? { unnamed } : {}) } as BotMark;
    for (const field of ['shown', 'rest'] as const) {
      if (kept[field] === undefined) continue;
      const visits = readBotSeries(kept[field]);
      if (!visits) return null;
      mark[field] = visits;
    }
    for (const field of ['kinds', 'near', 'beside'] as const) {
      if (kept[field] === undefined) continue;
      const list = readList(kept[field]);
      if (!list) return null;
      if (field === 'beside') {
        const rows = (kept[field] as unknown[][]).map(([, , at]) => mark.kinds?.[at as number]?.code);
        mark.beside = list.flatMap(({ code, shown }, index) => { const kind = rows[index]; return kind && shown ? [{ code, kind, shown }] : []; });
        if (mark.beside.length < list.length) return null;
      } else mark[field] = list;
    }
    return mark;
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
