import { ArrowRight } from "lucide-react";
import type { ReactNode } from "react";
import { BOT_MIN_VISITS_FOR_SHARE, type BotGroup } from "@noticeos/contract/bot-detector";
import type { BotAnswer, BotParts } from "@shared/bot-detector";
import { HandoffTaskBadge } from "@/components/HandoffTaskBadge";
import { Button } from "@/components/ui/button";
import { isFixable, noRuleReason, type FixableBot } from "@/lib/bot-fix-task";
import { formatInt, formatSeriesDate } from "@/lib/format";
import { PartKey, SplitBar, type Part } from "./BotMarks";
import { burstSentence, ceilPercent, countVisits, floorPercent, gapSentence, roundPercent, upToPeople } from "./bot-figures";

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
      {answer.left ? (
        <p className="m-0 mt-2 text-sm text-muted-foreground">
          The largest bot, "<bdi>{answer.left.name}</bdi>", was last seen on {formatSeriesDate(answer.left.lastSeen)}. These numbers start the day after.
        </p>
      ) : null}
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
  if (answer.state === "none") {
    return parts ? (
      <p className="m-0">
        {parts.notChecked > 0 || parts.unclear > 0
          ? `${formatInt(parts.people)} of ${countVisits(parts.visits)} show no sign of a bot.` : `None of the ${countVisits(parts.visits)} shows a sign of a bot.`}
        {parts.notChecked > 0 ? ` ${formatInt(parts.notChecked)} could not be checked, so a bot could still be among them.` : ""}
        {parts.unclear > 0 ? ` ${formatInt(parts.unclear)} ${parts.unclear === 1 ? "is" : "are"} unclear.` : ""}
      </p>
    ) : null;
  }
  return (
    <p className="m-0">
      {parts && parts.bots > 0
        ? `That is ${formatInt(parts.bots)} of ${countVisits(parts.visits)}. Up to ${ceilPercent(upToPeople(parts), parts.visits) ?? "almost all"} are people. `
        : `${answer.bots === 1 ? "It" : "They"} came on days whose visits Google Analytics did not report in full, so Notice cannot say what share that is. `}
      {parts && parts.unclear > parts.bots ? `Notice cannot tell for ${formatInt(parts.unclear)}. ` : ""}
      {burstSentence(answer)}
    </p>
  );
}

/** What to do now: the fix that keeps the most visits out, the work that is
 * under way, or that there is nothing to do and why. */
export function MainAction({ state, candidates, bots, fixes, unsure, canAnswer, onFix }: {
  state: BotAnswer["state"];
  candidates: readonly FixableBot[];
  bots: readonly BotGroup[];
  fixes: ReadonlyMap<string, Parameters<typeof HandoffTaskBadge>[0]["handoff"]>;
  /** Groups and crowds that Notice cannot tell and nobody has answered. */
  unsure: number;
  canAnswer: boolean;
  onFix: (bot: FixableBot) => void;
}) {
  const [next] = candidates;
  if (next) {
    return (
      <>
        <Button type="button" onClick={() => onFix(next)} data-bot-fix-this="">Fix this <ArrowRight aria-hidden /></Button>
        <span className="min-w-0 text-sm text-muted-foreground wrap-anywhere">Keeps "<bdi>{next.name}</bdi>" out of your numbers</span>
      </>
    );
  }
  const working = bots.find((bot) => fixes.get(bot.id));
  if (working) {
    return <span className="inline-flex flex-wrap items-center gap-2 text-sm text-secondary-foreground wrap-anywhere">A task to fix "{working.name}" is open <HandoffTaskBadge handoff={fixes.get(working.id) ?? null} /></span>;
  }
  if (state !== "bots" && state !== "none") return null;
  const [refused] = bots.filter((bot) => !isFixable(bot));
  return (
    <>
      <p className="m-0 max-w-prose text-sm leading-relaxed text-secondary-foreground wrap-anywhere" data-bot-nothing-to-do="">
        <strong className="font-semibold text-foreground">Nothing to do.</strong>
        {refused ? ` ${noRuleReason(refused)}` : ""}
        {unsure > 0 ? ` Notice cannot tell for ${unsure === 1 ? "one group" : `${formatInt(unsure)} groups`} of visits.${canAnswer ? ` If you know who ${unsure === 1 ? "it is" : "they are"}, your answer counts.` : ""}` : ""}
      </p>
      {unsure > 0 ? (
        <Button type="button" variant="outline" size="sm" onClick={() => {
          const section = document.getElementById(UNSURE_ID);
          section?.scrollIntoView();
          section?.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
        }}>{unsure === 1 ? "Show it" : "Show them"}</Button>
      ) : null}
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

export function Figures({ parts, apart, largest }: {
  parts: BotParts;
  /** Likely bots on days that are not among these visits. */
  apart: number;
  largest?: { name: string; visits: number };
}) {
  const { visits } = parts;
  const found = parts.bots + apart;
  return (
    <section aria-label="Who made the visits" className="flex flex-col gap-4">
      <SplitBar parts={parts} />
      <dl className="m-0 grid gap-x-8 gap-y-5 @lg:grid-cols-2 @4xl:grid-cols-4">
        <Figure part="people" value={`Up to ${formatInt(upToPeople(parts))}`} percent={found > 0 && parts.bots === 0 ? null : ceilPercent(upToPeople(parts), visits)}>
          {formatInt(parts.people)} show no sign of a bot.{parts.notChecked > 0 && parts.unclear > 0 ? " The rest could not be checked or are unclear."
            : parts.notChecked > 0 ? " The rest could not be checked." : parts.unclear > 0 ? " The rest are unclear." : ""}
        </Figure>
        <Figure part="notChecked" value={formatInt(parts.notChecked)} percent={parts.notChecked > 0 ? roundPercent(parts.notChecked, visits) : null}>
          {parts.notChecked > 0 ? "Google Analytics counts them without saying what device they came from." : "Google Analytics described the device of every visit."}
        </Figure>
        <Figure part="unclear" value={formatInt(parts.unclear)} percent={parts.unclear > 0 ? roundPercent(parts.unclear, visits) : null}>
          {parts.unclear > 0 ? "Something is odd, and people could still explain it." : "Nothing here is in doubt."}
        </Figure>
        <Figure part="bots" value={found > 0 ? `At least ${formatInt(found)}` : "None found"} percent={apart > 0 ? null : floorPercent(parts.bots, visits)}>
          {found === 0 ? "No visit shows clear signs of a bot." : (
            <span className="wrap-anywhere">
              {largest ? <>"<bdi>{largest.name}</bdi>" made the most: {formatInt(largest.visits)}.</> : null}
              {apart > 0 ? ` ${parts.bots > 0 ? formatInt(apart) : "They"} came on days that are not part of the other three numbers.` : ""}
            </span>
          )}
        </Figure>
      </dl>
    </section>
  );
}
