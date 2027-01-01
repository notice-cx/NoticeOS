import { Bot, Undo2, UserRound } from "lucide-react";
import { useId, type MouseEvent } from "react";
import { listed } from "@noticeos/contract/bot-bursts";
import type { OutdatedCorrection } from "@noticeos/contract/bot-detector";
import { Button } from "@/components/ui/button";
import type { FindingDecision } from "@/hooks/useFindingDecisions";
import { formatInt, formatSeriesDate } from "@/lib/format";
import { cn } from "@/lib/utils";
import { countVisits, dayRange } from "./bot-figures";

/** A person's answer about one group or crowd. */
export interface Answering {
  /** `marked`: a bot. `dismissed`: real people. */
  given: FindingDecision | null;
  /** The day it was saved, once the store has it. */
  on: string | null;
  /** Answers about some of these visits, given while another row had them. */
  earlier?: readonly { verdict: "bot" | "people"; visits: number; later?: number; on: string | null }[];
  /** With null it takes back `given`, or without one those of `earlier`. Absent for somebody who may read this product and not change it. */
  answer?: (next: FindingDecision | null) => void;
}

const ANSWER = {
  dismissed: { Icon: UserRound, ask: "These are real people", said: "Marked as real people" },
  marked: { Icon: Bot, ask: "This is a bot", said: "Marked as a bot" },
} as const;

/** All visits of a row and their first day, when the row shows only some. */
interface Whole { visits: number; from: string }

/** What the person said before about some of the visits, newest first. People stay
 * people wherever their visits are, and who came later can be them too. "A bot" is
 * only named: the person never saw the rest of this row, so it asks whether that is
 * the bot too. */
function Earlier({ earlier, id, asks, whole }: { earlier: NonNullable<Answering["earlier"]>; id: string; asks: boolean; whole?: Whole }) {
  const said = (verdict: "bot" | "people", end: string) => {
    const answers = earlier.filter((answer) => answer.verdict === verdict);
    const days = [...new Set(answers.flatMap(({ on }) => on ?? []))].sort();
    const visits = answers.reduce((sum, answer) => sum + answer.visits, 0);
    const which = visits === 0 ? "You called earlier visits with this device"
      : whole ? `Of its ${countVisits(whole.visits)} since ${formatSeriesDate(whole.from)}, you called ${formatInt(visits)}` : `You called ${formatInt(visits)} of these visits`;
    return answers.length === 0 ? null : `${which} ${verdict === "bot" ? "a bot" : "real people"}${days.length > 0 ? ` on ${listed(days.map((day) => formatSeriesDate(day)))}` : ""}${visits > 0 ? end : "."}`;
  };
  const later = earlier.reduce((sum, answer) => sum + (answer.later ?? 0), 0);
  return (
    <p id={id} className="m-0 w-full max-w-prose text-sm leading-relaxed text-foreground" data-bot-earlier="">
      {[said("people", ", and they count as people."),
        later > 0 && `${formatInt(later)} later ${later === 1 ? "visit can be from the same people, so it counts" : "visits can be from the same people, so they count"} as unclear${asks ? " until you answer" : ""}.`,
        said("bot", `. They are in a new row now.${asks ? " Is all of it a bot?" : ""}`)].filter(Boolean).join(" ")}
    </p>
  );
}

/** The two answers, or the one that was given with the way back. An answer
 * belongs to what the person saw. The detection leaves out of it what can be
 * somebody else's: then the person is asked again, about some of the visits or
 * about all of them. Those can lie between days that the answer covers, or on one
 * of them, so the sentences do not call them later visits. */
export function Reply({ name, answering, settled, outdated, leftAs = ", so they count as unclear", elsewhere, whole, offer, question, quiet = false }: {
  name: string;
  answering: Answering;
  /** The detection's report follows the answer. */
  settled: boolean;
  /** The visits that the answer does not cover. */
  outdated?: OutdatedCorrection;
  /** Where those count. */
  leftAs?: string;
  /** What an answer decides beside the visits that the row shows. */
  elsewhere?: { visits: number; from: string; to: string } | null;
  /** With `elsewhere`, since an earlier answer can be about those visits too. */
  whole?: Whole;
  offer: readonly FindingDecision[];
  question?: string;
  /** Beside an action that matters more. */
  quiet?: boolean;
}) {
  const { given, on, earlier = [], answer } = answering;
  const said = useId();
  const before = useId();
  const also = useId();
  // Safari does not focus a button that is clicked, and the keyboard's place is
  // kept from there once the button has given way to the other ones.
  const press = (next: FindingDecision | null) => ({ currentTarget }: MouseEvent<HTMLButtonElement>) => { currentTarget.focus(); answer?.(next); };
  const buttons = offer.map((next) => {
    const { Icon, ask } = ANSWER[next];
    return <Button key={next} type="button" variant="outline" size="sm" className={cn(quiet && "bg-transparent font-normal text-secondary-foreground shadow-none")} aria-label={`${ask}: ${name}`} aria-describedby={elsewhere ? also : undefined} onClick={press(next)}><Icon aria-hidden />{ask}</Button>;
  });
  const undo = <Button type="button" variant="outline" size="sm" aria-label={`Undo the ${given ? "" : "earlier "}answer about ${name}`} aria-describedby={given ? said : before} onClick={press(null)}><Undo2 aria-hidden />Undo</Button>;
  const told = earlier.length > 0 ? <Earlier id={before} earlier={earlier} asks={given === null && answer !== undefined} whole={whole} /> : null;
  const marked = given ? <><strong className="font-semibold text-foreground">{ANSWER[given].said}</strong>{on ? ` on ${formatSeriesDate(on)}` : ""}.</> : null;
  if (given && settled && !outdated) {
    return (
      <>
        <p role="status" className="m-0 flex flex-wrap items-center gap-x-3 gap-y-2 text-sm text-secondary-foreground" data-bot-answer="" data-bot-answered={given}>
          <span id={said}>{marked} The numbers on this page follow this answer.</span>
          {answer ? undo : null}
        </p>
        {told}
      </>
    );
  }
  const left = given ? (
    <p id={said} className="m-0 w-full max-w-prose text-sm leading-relaxed text-secondary-foreground" data-bot-answer-outdated="">
      {marked} {settled && outdated
        ? `It does not cover ${countVisits(outdated.visits)}, the first on ${formatSeriesDate(outdated.from)}: they can be somebody else's${leftAs}.${answer ? " A new answer covers them too." : ""}`
        : "It does not cover these visits: they can be somebody else's, so Notice shows its own answer again."}
    </p>
  ) : null;
  if (!answer) return <>{left}{told}</>;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2" data-bot-answer="">
      {left}
      {told}
      {question ? <span className="text-sm text-foreground">{question}</span> : null}
      <span className="flex flex-wrap gap-2">{buttons}{given ? settled && undo : told && undo}</span>
      {elsewhere ? (
        <span id={also} className="text-xs text-muted-foreground" data-bot-answer-also="">
          An answer also counts for {countVisits(elsewhere.visits)} on {elsewhere.from === elsewhere.to ? "" : "other days, "}{dayRange(elsewhere.from, elsewhere.to)}.
        </span>
      ) : null}
    </div>
  );
}
