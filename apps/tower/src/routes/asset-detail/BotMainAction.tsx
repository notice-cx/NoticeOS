import { ArrowRight } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import type { BotGroup } from "@noticeos/contract/bot-detector";
import type { BotAnswer, BotParts } from "@shared/bot-detector";
import { shiftLabel } from "@shared/surface";
import { Button } from "@/components/ui/button";
import { coversPart, isFixable, mayGetRule, noRuleReason, type FixableBot } from "@/lib/bot-fix-task";
import { formatInt, formatSeriesDate } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { BotFixed } from "./bot-fixes";
import { countVisits, dayList, knownByDay, manyAreOdd, oddIsLarge, roundPercent } from "./bot-figures";

/** The section the main action leads to when nothing needs a fix. */
export const UNSURE_ID = "not-sure";

/** On a phone the main button comes right under the answer at full width, and what
 * it does stands below it. Anything else here follows. */
const FIRST = "max-sm:order-first";
const MAIN_BUTTON = `${FIRST} max-sm:w-full`;

const Advice = ({ children }: { children: ReactNode }) => (
  <p className="m-0 w-full max-w-prose text-sm leading-relaxed text-secondary-foreground wrap-anywhere" data-bot-advice="">{children}</p>
);

const Strong = ({ children }: { children: ReactNode }) => <strong className="font-semibold text-foreground">{children}</strong>;

const Name = ({ of }: { of: string }) => <>"<bdi>{of}</bdi>"</>;

/** Which bot is meant, in the words that the sentence above used for it. */
function BotCalled({ bot, answer }: { bot: BotGroup; answer: BotAnswer }) {
  const day = knownByDay(bot, answer);
  return day ? <>{day}</> : <>the bot <Name of={bot.name} /></>;
}

/** What the press of Fix this does, for whom, and what it does not do. A part of a
 * bot is a percentage: its visits are those of the whole report, and the figures
 * beside this are about fewer days. */
function FixSays({ bot, answer, product }: { bot: FixableBot; answer: BotAnswer; product: string }) {
  const part = coversPart(bot) ? roundPercent(bot.fix.catches, bot.visits) : null;
  return (
    <span id="bot-fix-says" className={cn("min-w-0 max-w-md flex-1 basis-60 text-sm leading-relaxed text-muted-foreground wrap-anywhere", FIRST)}>
      Prepares a task for whoever works on <bdi>{product}</bdi>: keep {part ? "a part of " : ""}<BotCalled bot={bot} answer={answer} /> out of Google Analytics{part ? `, ${part} of its visits` : ""}. Nobody is blocked, and past numbers do not change.
    </span>
  );
}

/** A bot without a rule, in two sentences. How Notice knows it, and who a rule
 * could leave out, is in its row. */
function NoRule({ bot, answer, obvious }: { bot: BotGroup; answer: BotAnswer; obvious: boolean }) {
  if (mayGetRule(bot)) {
    return (
      <>
        <Strong>{obvious ? "Too early for a fix:" : <>Too early to fix the bot <Name of={bot.name} />:</>}</Strong>{" "}
        Google Analytics is still counting {dayList(bot.provisionalDates)}. If the numbers hold, Notice offers one then.
      </>
    );
  }
  const day = knownByDay(bot, answer);
  return <><Strong>{day ? `T${day.slice(1)}` : <>The bot <Name of={bot.name} /></>} has no fix.</Strong> {noRuleReason(bot)}</>;
}

const ShowPeopleOnly = ({ to }: { to: string }) => (
  <>
    <Button asChild aria-describedby="bot-people-says" className={MAIN_BUTTON}><Link to={to}>Show people only <ArrowRight aria-hidden /></Link></Button>
    <span id="bot-people-says" className={cn("min-w-0 max-w-md flex-1 basis-60 text-sm leading-relaxed text-muted-foreground", FIRST)}>
      Opens your visits without the likely bots. Visits that Notice cannot tell stay in. This only changes what you see.
    </span>
  </>
);

/** Leads to the groups that nobody can name yet, and puts the keyboard there. */
const ToUnsure = ({ main, children }: { main: boolean; children: ReactNode }) => (
  <Button type="button" variant={main ? "default" : "outline"} size={main ? "default" : "sm"} className={main ? MAIN_BUTTON : undefined} onClick={() => {
    const section = document.getElementById(UNSURE_ID);
    section?.scrollIntoView();
    section?.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
  }}>{children}</Button>
);

interface UnsureGroups {
  groups: number;
  largest: {
    name: string;
    visits: number;
    /** What stands out about one that is larger than all known visitors. */
    fact?: string;
  };
}

/** The groups nobody can name yet, and the person who may know them. */
function Unsure({ groups, largest, canAnswer, lead, main = false }: UnsureGroups & {
  canAnswer: boolean;
  lead?: string;
  /** Whether this is what to do first. */
  main?: boolean;
}) {
  const many = groups > 1;
  return (
    <>
      <Advice>
        {lead ? <><Strong>{lead}</Strong> </> : null}
        {many ? `${formatInt(groups)} groups of visits look odd` : "One group of visits looks odd"}{main ? <>{many ? ", and the largest is " : ": "}<Name of={largest.name} /> with {countVisits(largest.visits)}</> : null}.{main && largest.fact ? ` ${largest.fact}` : ""}
        {canAnswer ? ` If you know who ${many ? "they are" : "it is"}, tell Notice, and the numbers follow your answer.` : ""}
      </Advice>
      <ToUnsure main={main}>{main ? (groups === 1 ? "See the odd group" : `See the ${formatInt(groups)} odd groups`) : groups === 1 ? "Show it" : "Show them"}</ToUnsure>
    </>
  );
}

/** What the visits are since a bot stopped coming, and what to do about those. */
function Since({ lead, bot, parts, unsure, canAnswer, peopleOnly, more }: {
  /** Null where the line above has said all about the bot. */
  lead: ReactNode;
  bot: BotGroup;
  /** Null until several days since then are finished. */
  parts: BotParts | null;
  unsure: UnsureGroups | null;
  canAnswer: boolean;
  peopleOnly: string;
  more: ReactNode;
}) {
  const from = formatSeriesDate(shiftLabel(bot.lastSeen, 1));
  if (parts && unsure && manyAreOdd(parts)) {
    return (
      <>
        <Advice>
          {lead ? <>{lead} </> : null}Since {from}, {formatInt(parts.unclear)} of {countVisits(parts.visits)} look odd, and Notice cannot tell who made them.{canAnswer ? " If you know who they are, tell Notice." : ""}
        </Advice>
        <ToUnsure main>{unsure.groups === 1 ? "See the odd group" : "See the odd groups"}</ToUnsure>
      </>
    );
  }
  const clear = parts?.bots === 0 ? `Since ${from}, Notice has found no clear bot.` : null;
  return (
    <>
      {lead || clear ? <Advice>{lead}{lead && clear ? " " : null}{clear}</Advice> : null}
      <ShowPeopleOnly to={peopleOnly} />
      {more}
    </>
  );
}

/** What to do now: the fix, the work that is under way, the visits since a bot
 * stopped coming, the numbers without the bots where no fix is offered, or the
 * odd visits that somebody may know. Only a page without likely bots, and
 * without many odd visits, has nothing to do. */
export function MainAction({ answer, product, next, working, away, finished, busyTime, bots, smallerFix, unsure, canAnswer, peopleOnly, onFix }: {
  answer: BotAnswer;
  product: string;
  /** The bot to act on first: still coming, and without a task. */
  next: BotGroup | null;
  /** The bot somebody works on, and its task. */
  working: { bot: BotGroup; task: ReactNode } | null;
  /** A bot that has not come for several days and that the detection does not
   * call gone yet, and the visits since. Nothing else needs work then. */
  away: { bot: BotGroup; since: BotParts | null } | null;
  /** The largest bot that needs nothing any more, its fix that is live, and the
   * visits since it was last seen. */
  finished: { bot: BotGroup; fix: BotFixed | null; since: BotParts | null } | null;
  /** The largest busy time that a person called a bot. */
  busyTime: string | null;
  bots: number;
  /** A bot with a rule, when the one to act on first has none. */
  smallerFix: FixableBot | null;
  /** Groups and crowds that Notice cannot tell and nobody has answered. */
  unsure: UnsureGroups | null;
  canAnswer: boolean;
  /** The visit numbers with the likely bots left out. */
  peopleOnly: string;
  onFix: (bot: FixableBot) => void;
}) {
  const odd = oddIsLarge(answer);
  if (answer.state !== "bots" && answer.state !== "none" && !odd) return null;
  if (answer.state !== "bots") {
    const lead = odd ? "Read these visit numbers with care." : "Nothing to do.";
    return unsure ? <Unsure {...unsure} canAnswer={canAnswer} lead={lead} main={odd} /> : <Advice><Strong>{lead}</Strong></Advice>;
  }
  // Beside likely bots, a few unclear groups are not what to look at first.
  const more = odd && unsure ? <Unsure {...unsure} canAnswer={canAnswer} /> : null;
  /** Nobody asks which bot is meant: the sentence above is about it, or there is
   * only one. */
  const obvious = (bot: BotGroup): boolean => bots === 1 || knownByDay(bot, answer) !== null;
  const shared = { unsure, canAnswer, peopleOnly, more };
  const lastSeen = (bot: BotGroup) => <>, <Name of={bot.name} />, was last seen on {formatSeriesDate(bot.lastSeen)}.</>;
  if (next && isFixable(next)) {
    return (
      <>
        <Button type="button" aria-describedby="bot-fix-says" className={MAIN_BUTTON} onClick={() => onFix(next)} data-bot-fix-this="">Fix this <ArrowRight aria-hidden /></Button>
        <FixSays bot={next} answer={answer} product={product} />
        {more}
      </>
    );
  }
  if (working) {
    return (
      <>
        <span className="inline-flex flex-wrap items-center gap-2 text-sm text-secondary-foreground wrap-anywhere"><span>A task to fix <BotCalled bot={working.bot} answer={answer} /> is open</span> {working.task}</span>
        {more}
      </>
    );
  }
  // The line above the action says when the bot it is about was last seen.
  if (away) return <Since {...shared} bot={away.bot} parts={away.since} lead={obvious(away.bot) ? null : <>One bot{lastSeen(away.bot)}</>} />;
  if (!next && finished) {
    const { bot, fix, since } = finished;
    return (
      <Since {...shared} bot={bot} parts={since} lead={<><Strong>{fix?.result.partly ? "Notice has no further fix." : "Nothing is left to fix."}</Strong> {fix
        ? <>The fix for <BotCalled bot={bot} answer={answer} /> went live on {formatSeriesDate(fix.on)}{fix.result.partly ? " and keeps out the part that a rule can match" : ""}. "After a fix" below shows what became of it.</>
        : obvious(bot) ? null : <>The largest bot{lastSeen(bot)}</>}</>} />
    );
  }
  return (
    <>
      <Advice>
        {next ? <NoRule bot={next} answer={answer} obvious={obvious(next)} />
          : busyTime ? <><Strong>The busy time <Name of={busyTime} /> has no fix.</Strong> A fix can only keep out one kind of device.</> : null}
        {smallerFix ? <> The smaller bot <Name of={smallerFix.name} /> has one, in the list below.</> : null}
      </Advice>
      <ShowPeopleOnly to={peopleOnly} />
      {more}
    </>
  );
}
