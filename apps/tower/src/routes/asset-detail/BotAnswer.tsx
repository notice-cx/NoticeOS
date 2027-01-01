import type { ReactNode } from "react";
import { BOT_MIN_VISITS_FOR_SHARE } from "@noticeos/contract/bot-detector";
import type { BotAnswer, BotParts } from "@shared/bot-detector";
import { formatInt } from "@/lib/format";
import { ComingLine, PartKey, SplitBar, type Part } from "./BotMarks";
import { answerSentence, countVisits, gapSentence, oddIsLarge, partPercents, storySentence } from "./bot-figures";

/** What stands under the headline: the count behind it, what explains it, and
 * whether it is over. */
export function AnswerText({ answer, visits }: { answer: BotAnswer; visits: number }) {
  return (
    <>
      <Reason answer={answer} visits={visits} />
      <ComingLine answer={answer} />
    </>
  );
}

/** Which days are not whole. */
export function AnswerGaps({ gaps }: Pick<BotAnswer, "gaps">) {
  const text = gapSentence(gaps);
  return text ? <p className="m-0 mt-2 max-w-prose text-sm text-muted-foreground wrap-anywhere max-sm:order-last max-sm:mt-3" data-bot-gaps="">{text}</p> : null;
}

function Reason({ answer, visits }: { answer: BotAnswer; visits: number }) {
  const { parts } = answer;
  // Visits that are too many to leave out are told first, whatever is finished.
  if (oddIsLarge(answer)) return <p className="m-0">{[answerSentence(answer), storySentence(answer.story)].filter(Boolean).join(" ")}</p>;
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
        {parts || answer.gaps.cut.length > 0 ? "Notice needs a day that is whole and fully counted to say whether bots came, and has none here yet."
          : "Google Analytics has not described the devices behind these visits, and Notice needs them to tell bots from people. It answers after the first days that have them."}
      </p>
    );
  }
  return <p className="m-0">{[answerSentence(answer), storySentence(answer.story)].filter(Boolean).join(" ")}</p>;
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

export function Figures({ parts, odd, apart, oddApart }: {
  parts: BotParts;
  /** Whether the answer opens with the odd visits, which can be bots. */
  odd: boolean;
  /** Likely bots, and a large odd group, on days that are not among these visits. */
  apart: number;
  oddApart: number;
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
          {oddApart > 0 ? ` ${parts.unclear > 0 ? `Another ${formatInt(oddApart)}` : `The ${formatInt(oddApart)} above`} came on days that are in none of these four numbers.` : ""}
        </Figure>
        <Figure part="bots" value={parts.bots > 0 ? `At least ${formatInt(parts.bots)}` : apart > 0 ? "None on these days" : odd ? "None for sure" : "None found"} percent={percent.bots}>
          {parts.bots > 0 ? "They behave like a program, not a person. There can be more where Notice cannot tell." : apart > 0 ? "" : odd ? "The odd visits can be bots too." : "No visit shows clear signs of a bot."}
          {apart > 0 ? ` ${parts.bots > 0 ? `Another ${formatInt(apart)}` : `The ${formatInt(apart)} above`} came on days that are in none of these four numbers.` : ""}
        </Figure>
      </dl>
    </section>
  );
}
