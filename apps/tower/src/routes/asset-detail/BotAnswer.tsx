import { ArrowRight } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { BOT_MIN_VISITS_FOR_SHARE, type BotGroup } from "@noticeos/contract/bot-detector";
import type { BotAnswer, BotParts } from "@shared/bot-detector";
import { Button } from "@/components/ui/button";
import { noRuleReason, type FixableBot } from "@/lib/bot-fix-task";
import { formatInt } from "@/lib/format";
import { PartKey, SplitBar, type Part } from "./BotMarks";
import { answerSentence, burstSentence, countVisits, gapSentence, knownByDay, partPercents } from "./bot-figures";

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
        {visits > 0 ? `Google Analytics counted ${countVisits(visits)} in these days.` : "Google Analytics has no visits for these days."} Notice needs {formatInt(BOT_MIN_VISITS_FOR_SHARE)} to say how many look automated.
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

/** Which bot is meant, in the words that the sentence above used for it. */
function BotCalled({ bot, answer }: { bot: BotGroup; answer: BotAnswer }) {
  const day = knownByDay(bot, answer);
  return day ? <>{day}</> : <>the bot "<bdi>{bot.name}</bdi>"</>;
}

const Advice = ({ children }: { children: ReactNode }) => (
  <p className="m-0 w-full max-w-prose text-sm leading-relaxed text-secondary-foreground wrap-anywhere" data-bot-advice="">{children}</p>
);

function ShowUnclear({ groups }: { groups: number }) {
  return (
    <Button type="button" variant="outline" size="sm" onClick={() => {
      const section = document.getElementById(UNSURE_ID);
      section?.scrollIntoView();
      section?.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
    }}>{groups === 1 ? "Show it" : "Show them"}</Button>
  );
}

/** Why no fix is offered although bots were found. */
function noFixReason(coming: readonly BotGroup[], bots: readonly BotGroup[]): string {
  const reasons = new Set(coming.map(noRuleReason));
  if (coming.length > 0) {
    return `Notice has no fix to offer for ${coming.length === 1 ? "this bot" : "these bots"}. ${reasons.size === 1 ? [...reasons][0] : "Each one below says why."}`;
  }
  return bots.length > 0 ? "There is nothing left to fix: these bots have stopped coming, or their fix is already live."
    : "Notice has no fix to offer here: it can only keep out one kind of device, and not a whole busy time.";
}

/** What to do now: the fix that keeps the most visits out, the work that is
 * under way, or the numbers without the bots where no fix is offered. Only a
 * page without likely bots says that there is nothing to do. */
export function MainAction({ answer, candidates, working, bots, coming, unsure, canAnswer, peopleOnly, onFix }: {
  answer: BotAnswer;
  /** Bots with a rule that nobody works on yet. */
  candidates: readonly FixableBot[];
  /** The bot somebody works on, and its task. */
  working: { bot: BotGroup; task: ReactNode } | null;
  bots: readonly BotGroup[];
  /** Those among them that neither stopped nor have a fix that is live. */
  coming: readonly BotGroup[];
  /** Groups and crowds that Notice cannot tell and nobody has answered. */
  unsure: number;
  canAnswer: boolean;
  /** The visit numbers with the likely bots left out. */
  peopleOnly: string;
  onFix: (bot: FixableBot) => void;
}) {
  const [next] = candidates;
  if (next) {
    return (
      <>
        <Button type="button" aria-describedby="bot-fix-says" onClick={() => onFix(next)} data-bot-fix-this="">Fix this <ArrowRight aria-hidden /></Button>
        <span id="bot-fix-says" className="min-w-0 max-w-md flex-1 basis-60 text-sm leading-relaxed text-muted-foreground wrap-anywhere">
          Prepares a task to keep <BotCalled bot={next} answer={answer} /> out of Google Analytics. Nobody is blocked, and past numbers do not change.
        </span>
      </>
    );
  }
  if (working) {
    return <span className="inline-flex flex-wrap items-center gap-2 text-sm text-secondary-foreground wrap-anywhere"><span>A task to fix <BotCalled bot={working.bot} answer={answer} /> is open</span> {working.task}</span>;
  }
  if (answer.state !== "bots" && answer.state !== "none") return null;
  // Beside likely bots, a few unclear groups are not what to look at first.
  const cannotTell = unsure > 0 && (answer.state === "none" || !answer.parts || answer.parts.unclear > answer.parts.bots) ? `Notice cannot tell for ${unsure === 1 ? "one group" : `${formatInt(unsure)} groups`} of visits.${canAnswer ? ` If you know who ${unsure === 1 ? "it is" : "they are"}, your answer counts.` : ""}` : "";
  if (answer.state === "none") {
    return (
      <>
        <Advice><strong className="font-semibold text-foreground">Nothing to do.</strong> {cannotTell}</Advice>
        {cannotTell ? <ShowUnclear groups={unsure} /> : null}
      </>
    );
  }
  return (
    <>
      <Advice>{noFixReason(coming, bots)} You can still read your visit numbers without likely bots.</Advice>
      <Button asChild><Link to={peopleOnly}>Show people only <ArrowRight aria-hidden /></Link></Button>
      {cannotTell ? <><Advice>{cannotTell}</Advice><ShowUnclear groups={unsure} /></> : null}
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
      <dd className="m-0 text-xs leading-relaxed text-muted-foreground">{children}</dd>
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
          {parts.notChecked > 0 ? "Notice cannot tell: Google Analytics gave no details about the device." : "Google Analytics gave device details for every visit."}
        </Figure>
        <Figure part="unclear" value={formatInt(parts.unclear)} percent={percent.unclear}>
          {parts.unclear > 0 ? "Notice cannot tell: there are details and something is odd, but these can still be people." : "No other visit looks odd."}
        </Figure>
        <Figure part="bots" value={parts.bots > 0 ? `At least ${formatInt(parts.bots)}` : apart > 0 ? "None on these days" : "None found"} percent={percent.bots}>
          {parts.bots > 0 ? "They behave like a program, not a person. There can be more where Notice cannot tell." : apart > 0 ? "" : "No visit shows clear signs of a bot."}
          {apart > 0 ? ` ${parts.bots > 0 ? `Another ${formatInt(apart)}` : `The ${formatInt(apart)} above`} came on days that are in none of these four numbers.` : ""}
        </Figure>
      </dl>
    </section>
  );
}
