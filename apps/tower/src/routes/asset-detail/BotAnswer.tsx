import { ArrowRight } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { BOT_MIN_VISITS_FOR_SHARE, type BotGroup } from "@noticeos/contract/bot-detector";
import type { BotAnswer, BotParts } from "@shared/bot-detector";
import { Button } from "@/components/ui/button";
import { coversPart, isFixable, mayGetRule, noRuleReason, type FixableBot } from "@/lib/bot-fix-task";
import { formatInt, formatSeriesDate } from "@/lib/format";
import { PartKey, SplitBar, type Part } from "./BotMarks";
import { answerSentence, burstSentence, countVisits, dayList, firstSentence, gapSentence, knownByDay, oddIsLarge, partPercents } from "./bot-figures";

/** The section the main action leads to when nothing needs a fix. */
export const UNSURE_ID = "not-sure";

/** What stands under the headline: the count behind it, what explains it, and
 * which days are not whole. */
export function AnswerText({ answer, visits }: { answer: BotAnswer; visits: number }) {
  const gaps = gapSentence(answer.gaps);
  return (
    <>
      <Reason answer={answer} visits={visits} />
      {gaps ? <p className="m-0 mt-2 text-sm text-muted-foreground" data-bot-gaps="">{gaps}</p> : null}
    </>
  );
}

function Reason({ answer, visits }: { answer: BotAnswer; visits: number }) {
  const { parts } = answer;
  if (answer.state === "few") {
    return (
      <p className="m-0">
        {visits === 0 ? "Google Analytics has no visits for these days."
          : answer.settled < visits ? `Google Analytics has finished counting and describing only ${countVisits(answer.settled)} in these days.`
            : `Google Analytics counted ${countVisits(visits)} in these days.`} Notice needs {formatInt(BOT_MIN_VISITS_FOR_SHARE)} to say how many look automated.
      </p>
    );
  }
  if (answer.state === "cannot-tell") {
    return (
      <p className="m-0">
        {parts ? "Notice needs a day that is whole and fully counted to say whether bots came, and has none here yet."
          : "Google Analytics has not described the devices behind these visits, and Notice needs them to tell bots from people. It answers after the first days that have them."}
      </p>
    );
  }
  return <p className="m-0">{[answerSentence(answer), burstSentence(answer)].filter(Boolean).join(" ")}</p>;
}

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

/** What the press of Fix this does, for whom, and what it does not do. */
function FixSays({ bot, answer, product }: { bot: FixableBot; answer: BotAnswer; product: string }) {
  return (
    <span id="bot-fix-says" className="min-w-0 max-w-md flex-1 basis-60 text-sm leading-relaxed text-muted-foreground wrap-anywhere">
      Prepares a task for whoever works on <bdi>{product}</bdi>: keep {coversPart(bot) ? "a part of " : ""}<BotCalled bot={bot} answer={answer} /> out of Google Analytics{coversPart(bot)
        ? `, ${formatInt(bot.fix.catches)} of its ${countVisits(bot.visits)}` : ""}. Nobody is blocked, and past numbers do not change.
    </span>
  );
}

/** A bot without a rule: which one it is, how Notice knows, and why no fix is
 * offered, or what it still waits for. */
function NoRule({ bot, answer, isOnly }: { bot: BotGroup; answer: BotAnswer; isOnly: boolean }) {
  const day = knownByDay(bot, answer);
  return (
    <>
      <Strong>{day ? `${day.charAt(0).toUpperCase()}${day.slice(1)}` : isOnly ? "The bot" : "The largest bot"} is <Name of={bot.name} />.</Strong>{" "}
      {bot.corrected ? "A person marked it as a bot." : firstSentence(bot.why)}{" "}
      {mayGetRule(bot)
        ? `Notice is fairly sure, and a fix needs more than that. It can follow once Google Analytics has finished counting ${dayList(bot.provisionalDates)}, if the numbers confirm it.`
        : noRuleReason(bot)}
    </>
  );
}

const ShowPeopleOnly = ({ to }: { to: string }) => (
  <>
    <Button asChild aria-describedby="bot-people-says"><Link to={to}>Show people only <ArrowRight aria-hidden /></Link></Button>
    <span id="bot-people-says" className="min-w-0 max-w-md flex-1 basis-60 text-sm leading-relaxed text-muted-foreground">
      Opens your visits without the likely bots. This only changes what you see.
    </span>
  </>
);

/** The groups nobody can name yet, and the person who may know them. */
function Unsure({ groups, largest, canAnswer, lead, main = false }: {
  groups: number;
  largest: { name: string; visits: number };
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
        {many ? `${formatInt(groups)} groups of visits look odd` : "One group of visits looks odd"}{main ? <>{many ? ", and the largest is " : ": "}<Name of={largest.name} /> with {countVisits(largest.visits)}</> : null}.
        {canAnswer ? ` If you know who ${many ? "they are" : "it is"}, tell Notice, and the numbers follow your answer.` : ""}
      </Advice>
      <Button type="button" variant={main ? "default" : "outline"} size={main ? "default" : "sm"} onClick={() => {
        const section = document.getElementById(UNSURE_ID);
        section?.scrollIntoView();
        section?.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
      }}>{main ? (groups === 1 ? "See the odd group" : `See the ${formatInt(groups)} odd groups`) : groups === 1 ? "Show it" : "Show them"}</Button>
    </>
  );
}

/** What to do now: the fix, the work that is under way, the numbers without the
 * bots where no fix is offered, or the odd visits that somebody may know. Only a
 * page without likely bots, and without many odd visits, has nothing to do. */
export function MainAction({ answer, product, next, working, finished, busyTime, bots, smallerFix, unsure, canAnswer, peopleOnly, onFix }: {
  answer: BotAnswer;
  product: string;
  /** The bot to act on first: still coming, and without a task. */
  next: BotGroup | null;
  /** The bot somebody works on, and its task. */
  working: { bot: BotGroup; task: ReactNode } | null;
  /** The largest bot that needs nothing any more, and the day its fix went live. */
  finished: { bot: BotGroup; fixedOn: string | null } | null;
  /** The largest busy time that a person called a bot. */
  busyTime: string | null;
  bots: number;
  /** A bot with a rule, when the one to act on first has none. */
  smallerFix: FixableBot | null;
  /** Groups and crowds that Notice cannot tell and nobody has answered. */
  unsure: { groups: number; largest: { name: string; visits: number } } | null;
  canAnswer: boolean;
  /** The visit numbers with the likely bots left out. */
  peopleOnly: string;
  onFix: (bot: FixableBot) => void;
}) {
  if (answer.state !== "bots" && answer.state !== "none") return null;
  const odd = oddIsLarge(answer);
  if (answer.state === "none") {
    const lead = odd ? "Read these visit numbers with care." : "Nothing to do.";
    return unsure ? <Unsure {...unsure} canAnswer={canAnswer} lead={lead} main={odd} /> : <Advice><Strong>{lead}</Strong></Advice>;
  }
  // Beside likely bots, a few unclear groups are not what to look at first.
  const more = odd && unsure ? <Unsure {...unsure} canAnswer={canAnswer} /> : null;
  if (next && isFixable(next)) {
    return (
      <>
        <Button type="button" aria-describedby="bot-fix-says" onClick={() => onFix(next)} data-bot-fix-this="">Fix this <ArrowRight aria-hidden /></Button>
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
  return (
    <>
      <Advice>
        {next ? <NoRule bot={next} answer={answer} isOnly={bots === 1} />
          : finished ? <><Strong>Nothing is left to fix.</Strong> {finished.fixedOn
            ? <>The fix for <BotCalled bot={finished.bot} answer={answer} /> went live on {formatSeriesDate(finished.fixedOn)}. "After a fix" below shows what became of it.</>
            : <>{bots === 1 ? "The bot" : "The largest bot"}, <Name of={finished.bot.name} />, was last seen on {formatSeriesDate(finished.bot.lastSeen)}.</>}</>
            : busyTime ? <><Strong>The bot is the busy time <Name of={busyTime} />.</Strong> A person marked it as a bot. A fix can only keep out one kind of device, so there is none for a busy time.</> : null}
        {smallerFix ? <> Notice has a fix for a smaller bot, <Name of={smallerFix.name} />, in the list below.</> : null}
      </Advice>
      <ShowPeopleOnly to={peopleOnly} />
      {more}
    </>
  );
}

function Figure({ part, value, percent, children }: { part: Part; value: string; percent: string | null; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1" data-bot-figure={part}>
      <dt className="text-xs text-muted-foreground"><PartKey part={part} /></dt>
      <dd className="m-0 flex flex-wrap items-baseline gap-x-2.5 text-figure-sm tabular-nums text-foreground">
        {value}{" "}{percent ? <span className="text-sm font-medium tracking-normal text-muted-foreground">{percent}</span> : null}
      </dd>
      <dd className="m-0 text-xs leading-relaxed text-muted-foreground empty:hidden">{children}</dd>
    </div>
  );
}

export function Figures({ parts, apart }: {
  parts: BotParts;
  /** Likely bots on days that are not among these visits. */
  apart: number;
}) {
  const percent = partPercents(parts);
  return (
    <section aria-label="Who made the visits" className="flex flex-col gap-4">
      <SplitBar parts={parts} />
      <dl className="m-0 grid gap-x-8 gap-y-5 @lg:grid-cols-2 @4xl:grid-cols-4">
        <Figure part="people" value={formatInt(parts.people)} percent={percent.people}>They show no sign of a bot.</Figure>
        <Figure part="notChecked" value={formatInt(parts.notChecked)} percent={percent.notChecked}>
          {parts.notChecked > 0 ? "Notice cannot tell: Google Analytics gave no details about the device." : null}
        </Figure>
        <Figure part="unclear" value={formatInt(parts.unclear)} percent={percent.unclear}>
          {parts.unclear > 0 ? "Notice cannot tell: there are details and something is odd, but these can still be people." : null}
        </Figure>
        <Figure part="bots" value={parts.bots > 0 ? `At least ${formatInt(parts.bots)}` : apart > 0 ? "None on these days" : "None found"} percent={percent.bots}>
          {parts.bots > 0 ? "They behave like a program, not a person. There can be more where Notice cannot tell." : apart > 0 ? "" : "No visit shows clear signs of a bot."}
          {apart > 0 ? ` ${parts.bots > 0 ? `Another ${formatInt(apart)}` : `The ${formatInt(apart)} above`} came on days that are in none of these four numbers.` : ""}
        </Figure>
      </dl>
    </section>
  );
}
