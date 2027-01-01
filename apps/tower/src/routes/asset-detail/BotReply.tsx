import { Bot, Undo2, UserRound } from "lucide-react";
import { useId, type MouseEvent } from "react";
import type { OutdatedCorrection } from "@noticeos/contract/bot-detector";
import { Button } from "@/components/ui/button";
import type { FindingDecision } from "@/hooks/useFindingDecisions";
import { formatSeriesDate } from "@/lib/format";
import { cn } from "@/lib/utils";
import { countVisits } from "./bot-figures";

/** A person's answer about one group or crowd. */
export interface Answering {
  /** `marked`: a bot. `dismissed`: real people. */
  given: FindingDecision | null;
  /** The day it was saved, once the store has it. */
  on: string | null;
  /** Absent for somebody who may read this product and not change it. */
  answer?: (next: FindingDecision | null) => void;
}

const ANSWER = {
  dismissed: { Icon: UserRound, ask: "These are real people", said: "Marked as real people" },
  marked: { Icon: Bot, ask: "This is a bot", said: "Marked as a bot" },
} as const;

/** The two answers, or the one that was given with the way back. An answer
 * belongs to what the person saw. The detection leaves visits of other days out
 * of it when they can be somebody else's: then the person is asked again, about
 * some of the visits or about all of them. The days left out can lie between days
 * that the answer covers, so the sentence does not say "from this day on". */
export function Reply({ name, answering, settled, outdated, offer, question, quiet = false }: {
  name: string;
  answering: Answering;
  /** The detection's report follows the answer. */
  settled: boolean;
  /** The visits that the answer does not cover. */
  outdated?: OutdatedCorrection;
  offer: readonly FindingDecision[];
  question?: string;
  /** Beside an action that matters more. */
  quiet?: boolean;
}) {
  const { given, on, answer } = answering;
  const said = useId();
  // Safari does not focus a button that is clicked, and the keyboard's place is
  // kept from there once the button has given way to the other ones.
  const press = (next: FindingDecision | null) => ({ currentTarget }: MouseEvent<HTMLButtonElement>) => { currentTarget.focus(); answer?.(next); };
  const buttons = offer.map((next) => {
    const { Icon, ask } = ANSWER[next];
    return <Button key={next} type="button" variant="outline" size="sm" className={cn(quiet && "bg-transparent font-normal text-secondary-foreground shadow-none")} aria-label={`${ask}: ${name}`} onClick={press(next)}><Icon aria-hidden />{ask}</Button>;
  });
  const undo = <Button type="button" variant="outline" size="sm" aria-label={`Undo the answer about ${name}`} aria-describedby={said} onClick={press(null)}><Undo2 aria-hidden />Undo</Button>;
  const marked = given ? <><strong className="font-semibold text-foreground">{ANSWER[given].said}</strong>{on ? ` on ${formatSeriesDate(on)}` : ""}.</> : null;
  if (given && settled && !outdated) {
    return (
      <p role="status" className="m-0 flex flex-wrap items-center gap-x-3 gap-y-2 text-sm text-secondary-foreground" data-bot-answer="" data-bot-answered={given}>
        <span id={said}>{marked} The numbers on this page follow this answer.</span>
        {answer ? undo : null}
      </p>
    );
  }
  const left = given ? (
    <p id={said} className="m-0 w-full max-w-prose text-sm leading-relaxed text-secondary-foreground" data-bot-answer-outdated="">
      {marked} {settled && outdated
        ? `It does not cover ${countVisits(outdated.visits)} on other days, the first on ${formatSeriesDate(outdated.from)}: they can be somebody else's, so they count as unclear.${answer ? " A new answer covers them too." : ""}`
        : "These visits came later and can be somebody else's, so Notice shows its own answer again."}
    </p>
  ) : null;
  if (!answer) return left;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2" data-bot-answer="">
      {left}
      {question ? <span className="text-sm text-foreground">{question}</span> : null}
      <span className="flex flex-wrap gap-2">{buttons}{given && settled ? undo : null}</span>
    </div>
  );
}
