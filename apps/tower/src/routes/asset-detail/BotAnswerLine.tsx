import { ArrowRight } from "lucide-react";
import { Link } from "react-router-dom";
import type { BotAnswer } from "@shared/bot-detector";
import { Button } from "@/components/ui/button";
import { answerDays, botHeadline, burstSentence, ceilPercent, countVisits, roundPercent, upToPeople } from "./bot-figures";
import { ShareStrip } from "./BotMarks";

/** Overview's one line about automated visits. It speaks only when there is an
 * answer: without one the Bot Detector tab says what is missing. */
export function BotAnswerLine({ answer, to }: { answer: BotAnswer | null; to: string }) {
  if (!answer || (answer.state !== "bots" && answer.state !== "none")) return null;
  const { parts } = answer;
  const days = answerDays(answer);
  const eyebrow = (
    <p className="m-0 text-sm font-medium text-muted-foreground">
      <Link to={to} className="text-accent-text underline-offset-4 hover:underline">Bot Detector</Link>{days ? ` · ${days}` : ""}
    </p>
  );
  if (answer.state === "none") {
    return (
      <section aria-label="Bot Detector" data-bot-answer="none" className="flex flex-col gap-1">
        {eyebrow}
        <p className="m-0 text-base text-secondary-foreground">
          <strong className="font-semibold text-foreground">{botHeadline(answer)}</strong>
          {parts ? ` in ${countVisits(parts.visits)}.${parts.notChecked > 0 ? ` ${roundPercent(parts.notChecked, parts.visits)} of them could not be checked.` : ""}${parts.unclear > 0 ? ` ${roundPercent(parts.unclear, parts.visits)} are unclear.` : ""}` : "."}
        </p>
      </section>
    );
  }
  // Beside bots that are in no share, a ceiling of all visits would deny them.
  const people = parts && parts.bots > 0 ? ceilPercent(upToPeople(parts), parts.visits) : null;
  const sentence = [
    people ? `Up to ${people} are people.` : null,
    burstSentence(answer),
  ].filter(Boolean).join(" ");
  return (
    <section aria-label="Bot Detector" data-bot-answer="bots" className="grid gap-x-12 gap-y-5 @3xl:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
      <div className="min-w-0">
        {eyebrow}
        <h2 className="m-0 mt-1.5 text-balance text-figure-sm text-foreground">{botHeadline(answer)}</h2>
        {sentence ? <p className="m-0 mt-2 max-w-prose text-sm leading-relaxed text-secondary-foreground wrap-anywhere">{sentence}</p> : null}
        <Button asChild className="mt-4"><Link to={to}>See what to do <ArrowRight aria-hidden /></Link></Button>
      </div>
      <ShareStrip shares={answer.shares} />
    </section>
  );
}
