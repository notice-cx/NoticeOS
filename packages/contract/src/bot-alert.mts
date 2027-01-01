// The alert about bots that change what a site's numbers say: when it is
// raised, when it closes, and its words.
//
// One burst has one alert, for as long as the burst lasts and however often its
// numbers change. Only bots that Notice itself is at least fairly sure of can
// raise it. It is raised while Google still counts the day, because three days
// later the numbers have already been read. It names those days, and it closes
// when the finished numbers no longer support it.

import { GONE_DAYS, botBursts, botsIn, certain, formatCount, isLarge, isLikelyBot, listed, type BotBurst } from './bot-bursts.mts';
import { botAnsweredRow } from './bot-corrections.mts';
import { applyBotCorrections, BOT_MIN_VISITS_FOR_SHARE, likelyBotPercent, type BotCertainty, type BotCorrection, type BotMark, type BotReport } from './bot-detector.mts';

export const BOT_BURST_RULE_ID = 'bot-burst';

/** A bot that is back within four weeks, and not twice as large, is known. */
const KNOWN_DAYS = 28;
const LARGER = 2;

/** Why Notice closed an alert itself. `joined`: another alert tells of the same
 * burst. */
export type BotAlertEnd = 'people' | 'ended' | 'withdrawn' | 'joined';

/** What an alert says, as it is stored with each reading. */
export interface BotAlertFacts {
  from: string;
  to: string;
  bots: number;
  visits: number;
  peak: number;
  /** Visits of every other bot on these days, also of those a person named. With
   * `bots` they are the number that the page shows for these days. */
  others: number;
  /** All of them, largest first: what a person says about one is looked up here. */
  groups: { id: string; name: string }[];
  /** Null when a person confirmed the bot. */
  certainty: BotCertainty | null;
  why: string;
  /** Days that GA4 was still counting. */
  counting: string[];
  /** Days in between that are in none of these numbers. */
  leftOut: string[];
  /** A person said of every group that they are real people. */
  people: boolean;
  /** A person said so of some visits of these days, and no report says whether all
   * others are theirs too. */
  canBePeople: boolean;
  ended: BotAlertEnd | null;
}

export interface StoredBotAlert<Id> {
  id: Id;
  /** Nobody and nothing has resolved it. */
  open: boolean;
  facts: BotAlertFacts;
}

export type BotAlertChange<Id> =
  | { change: 'raise'; facts: BotAlertFacts }
  | { change: 'update' | 'close' | 'reopen'; id: Id; facts: BotAlertFacts };

const dayAfter = (date: string, days: number): string =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

const sharesBot = (facts: BotAlertFacts, ids: readonly string[]): boolean => facts.groups.some((group) => ids.includes(group.id));

const idsOf = (burst: BotBurst): string[] => burst.groups.map((entry) => entry.group.id);

const isOn = ({ from, to }: { from: string; to: string }, date: string): boolean => date >= from && date <= to;

/** Closer together than the days that end a burst. */
const isNear = (left: { from: string; to: string }, right: { from: string; to: string }): boolean =>
  left.from <= dayAfter(right.to, GONE_DAYS) && right.from <= dayAfter(left.to, GONE_DAYS);

const isSame = (facts: BotAlertFacts, burst: BotBurst): boolean => isNear(facts, burst) && sharesBot(facts, idsOf(burst));

const factsOf = (burst: BotBurst): BotAlertFacts => ({
  from: burst.from, to: burst.to, bots: burst.bots, visits: burst.visits, peak: burst.peak,
  others: burst.others,
  groups: burst.groups.map(({ group }) => ({ id: group.id, name: group.name })),
  certainty: burst.certainty, why: burst.groups[0]?.group.why ?? '',
  counting: burst.counting, leftOut: burst.leftOut, people: false, canBePeople: false, ended: null,
});

/** Whether a person saw visits of the alert's days in the row they answered about. */
const isAbout = ({ from, to, shown }: BotMark, facts: BotAlertFacts): boolean => (shown
  ? shown.some((visits, index) => visits > 0 && isOn(facts, dayAfter(to, index + 1 - shown.length))) : from <= facts.to && to >= facts.from);

/** Whether the report can still show the last day the alert is about, and its bots
 * on it. A report names only its largest groups and counts the others in its days,
 * so a bot that it does not name is not gone while such a day is full of bots. */
function canSee(report: BotReport, facts: BotAlertFacts): boolean {
  const day = report.days.find((entry) => entry.date === facts.to);
  if (day === undefined || day.truncated || day.basis !== 'devices') return false;
  if (facts.groups.every(({ id }) => report.groups.some((group) => group.id === id))) return true;
  const bots = day.bots ?? 0;
  const named = report.groups.filter(isLikelyBot).flatMap((group) => group.days).filter((entry) => entry.date === day.date)
    .reduce((total, entry) => total + certain(entry), 0);
  return !(isLarge(bots, day) && bots > named);
}

/**
 * What has to change in a site's alerts, given its newest report, what people
 * said about it, and every alert it has had. Pass the open alerts first.
 */
export function planBotAlerts<Id>(
  report: BotReport,
  corrections: readonly BotCorrection[],
  stored: readonly StoredBotAlert<Id>[],
  today: string,
): BotAlertChange<Id>[] {
  if (!report.window) return [];
  const corrected = applyBotCorrections(report, corrections);
  const cleared = new Set(corrected.groups.filter((group) => group.corrected && group.verdict === 'people').map((group) => group.id));
  const newestFirst = [...corrections].sort((a, b) => (a.at ?? '').localeCompare(b.at ?? '')).reverse();
  const isListed = (id: string, facts: BotAlertFacts) => report.groups.some((group) => group.id === id && group.days.some((day) => isOn(facts, day.date)));
  /** Whether a person called this group real people on the alert's days. An answer can
   * be about another row than the one it was given for, so the report with the answers
   * says it, and a newer answer there can call some of the visits a bot. When the report
   * has none of the visits any more, the newest answer that was about them counts.
   * "Real people" goes on to later days, so the alert keeps that word while an earlier
   * such answer is there. */
  const isCalledPeople = (id: string, facts: BotAlertFacts): boolean => {
    if (isListed(id, facts)) return cleared.has(id) && !corrected.groups.some((group) => group.id === id && group.days.some((day) => isOn(facts, day.date) && botsIn(group, day) > 0));
    const own = newestFirst.filter((answer) => botAnsweredRow(answer.id) === id);
    const about = own.find(({ mark }) => !mark || isAbout(mark, facts));
    return about ? about.verdict === 'people' : facts.people && own.some(({ verdict, mark }) => verdict === 'people' && mark!.from <= facts.to);
  };
  const alike = new Set([...cleared, ...corrected.groups.filter((group) => group.earlierAnswers?.some(({ verdict }) => verdict === 'people')).map((group) => group.id)]);
  // Notice's own verdict decides who can raise an alert: a person who has just
  // called a group a bot need not be told that it is one.
  const found = new Set(report.groups.filter(isLikelyBot).map((group) => group.id));
  const open = stored.filter((alert) => alert.open);
  const bursts = botBursts(
    corrected,
    (group) => found.has(group.id) && group.days.some((day) => botsIn(group, day) > 0),
    (groups, date) => open.some(({ facts }) => sharesBot(facts, groups.map((group) => group.id)) && isNear(facts, { from: date, to: date })),
  );
  const changes: BotAlertChange<Id>[] = [];
  const told = new Set<BotBurst>();
  const isCurrent = (burst: BotBurst) => !burst.over && burst.to >= dayAfter(today, -GONE_DAYS);

  for (const { id, open: isOpen, facts } of stored) {
    const said = facts.groups.every((group) => isCalledPeople(group.id, facts));
    const burst = said ? undefined : bursts.find((entry) => isSame(facts, entry));
    // What is left of a burst is a bot's. An alert whose days or devices have left
    // the report keeps what it said.
    const isShown = facts.groups.every((group) => isListed(group.id, facts));
    const canBePeople = !said && !burst && (isShown ? facts.groups.every((group) => alike.has(group.id)) : facts.canBePeople);
    const end = (ended: BotAlertEnd, now: BotAlertFacts = facts) => changes.push({ change: 'close', id, facts: { ...now, people: said, canBePeople, ended } });
    if (isOpen) {
      if (said) end('people');
      else if (burst && told.has(burst)) end('joined');
      else if (burst?.over) end('ended', factsOf(burst));
      else if (burst) changes.push({ change: 'update', id, facts: factsOf(burst) });
      else if (canBePeople) end('people');
      else if (facts.to < report.window.start) end('ended');
      else if (canSee(report, facts)) end('withdrawn');
    } else if (burst && !told.has(burst) && isCurrent(burst) && (facts.ended === 'people' || facts.ended === 'withdrawn')) {
      changes.push({ change: 'reopen', id, facts: factsOf(burst) });
    } else if (said !== facts.people || canBePeople !== facts.canBePeople) {
      changes.push({ change: 'update', id, facts: { ...facts, people: said, canBePeople } });
    }
    if (burst) told.add(burst);
  }

  for (const burst of bursts) {
    const isKnown = stored.some(({ facts }) => (facts.ended === null || facts.ended === 'ended') && !facts.people &&
      sharesBot(facts, idsOf(burst)) && dayAfter(facts.to, KNOWN_DAYS) >= burst.from && burst.peak < facts.peak * LARGER);
    if (!told.has(burst) && !isKnown && isCurrent(burst)) changes.push({ change: 'raise', facts: factsOf(burst) });
  }
  return changes;
}

// ---------------------------------------------------------------------------
// In words
// ---------------------------------------------------------------------------

/** "Dec 29", with a space that does not break. */
function shortDay(date: string): string {
  const at = new Date(`${date}T00:00:00Z`);
  return Number.isNaN(at.getTime()) ? date
    : at.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }).replace(' ', '\u00a0');
}

const SURE: Record<BotCertainty, string> = { high: 'very sure', medium: 'fairly sure' };

export interface BotAlertWords {
  /** What happened, and how much of the visits it was. */
  headline: string;
  /** How sure Notice is, and what it does to the numbers. */
  hint: string;
  /** The figures behind it. */
  rows: { label: string; text: string }[];
}

export function botAlertWords(facts: BotAlertFacts): BotAlertWords {
  const isOneDay = facts.from === facts.to;
  const days = isOneDay ? shortDay(facts.from) : `${shortDay(facts.from)} to ${shortDay(facts.to)}`;
  const visits = `${formatCount(facts.bots)} of ${formatCount(facts.visits)}`;
  const when = isOneDay ? `on ${days}` : `from ${days}`;
  const who = facts.groups.length === 1 ? 'A bot' : `${facts.groups.length} bots`;
  // Under 100 visits one visit would move the percentage by a whole point.
  const share = facts.visits < BOT_MIN_VISITS_FOR_SHARE ? null : likelyBotPercent(facts.bots, facts.visits);
  const headline = facts.people ? `Real people, not a bot — ${visits} visits ${when}`
    : facts.canBePeople ? `Visits that can be real people — ${visits} ${when}`
    : share ? `${who} made ${share} of the visits ${when} — ${visits}`
      : `${who} made ${visits} visits ${when}`;
  const sure = facts.certainty === null ? 'A person confirmed it.' : `Notice is ${SURE[facts.certainty]}.`;
  const counting = listed(facts.counting.map(shortDay));
  const hint = facts.people ? 'A person said so on the Bot Detector page.'
    : facts.canBePeople ? 'A person called visits of these days real people on the Bot Detector page, and these can be the same ones.'
    : facts.ended === 'ended' ? `For ${GONE_DAYS} finished days it made too few visits to change the numbers, or none.`
      : facts.ended === 'withdrawn' ? 'With newer numbers this is no longer a burst.'
        : facts.ended === 'joined' ? 'Another alert tells about the same visits.'
          : facts.ended === 'people' ? 'A person had called visits of these days real people. That answer is no longer in use.'
            : `${sure} Visits and rates for ${isOneDay ? 'this day' : 'these days'} include ${facts.groups.length === 1 ? 'it' : 'them'}.` +
              (counting ? ` Google is still counting ${counting}, so the numbers can change.` : '');
  return {
    headline, hint,
    rows: [
      { label: facts.groups.length === 1 ? 'Who' : 'Largest', text: [facts.groups[0]?.name, facts.why].filter(Boolean).join('. ') },
      ...(facts.groups.length > 1 ? [{ label: 'Also', text: listed(facts.groups.slice(1).map((group) => group.name)) }] : []),
      ...(facts.others > 0 ? [{ label: 'Other bots', text: `${formatCount(facts.others)} more visits ${isOneDay ? 'on this day' : 'on these days'}` }] : []),
      ...(facts.leftOut.length > 0 ? [{ label: 'Left out', text: `${listed(facts.leftOut.map(shortDay))}. Google Analytics has no complete numbers for ${facts.leftOut.length === 1 ? 'this day' : 'these days'}` }] : []),
      ...(isOneDay ? [] : [{ label: 'Busiest day', text: `${formatCount(facts.peak)} visits by ${facts.groups.length === 1 ? 'the bot' : 'the bots'}` }]),
    ],
  };
}

/** The facts of a stored reading, or null when it holds none this can read. */
export function readBotAlertFacts(value: unknown): BotAlertFacts | null {
  const facts = value as Partial<BotAlertFacts> | null;
  if (typeof facts !== 'object' || facts === null) return null;
  const { from, to, bots, visits, peak, groups, counting } = facts;
  const isRead = [from, to].every((day) => typeof day === 'string') && [bots, visits, peak].every((count) => typeof count === 'number') &&
    Array.isArray(groups) && groups.length > 0 && groups.every((group) => typeof group?.id === 'string' && typeof group.name === 'string') && Array.isArray(counting);
  if (!isRead) return null;
  return {
    ...facts as BotAlertFacts,
    others: facts.others ?? 0, leftOut: facts.leftOut ?? [], certainty: facts.certainty ?? null, why: facts.why ?? '', people: facts.people === true, canBePeople: facts.canBePeople === true, ended: facts.ended ?? null,
  };
}
