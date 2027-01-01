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
  /** Other answers about some of these visits, most of them given for another row. */
  earlier?: readonly { verdict: "bot" | "people"; visits: number; unsure?: number; on: string | null }[];
  /** With null it takes back `given`, or without one those of `earlier`. Absent for somebody who may read this product and not change it. */
  answer?: (next: FindingDecision | null) => void;
}

const ANSWER = {
  dismissed: { Icon: UserRound, ask: "These are real people", said: "Marked as real people" },
  marked: { Icon: Bot, ask: "This is a bot", said: "Marked as a bot" },
} as const;

/** All visits of a row and their first day, when the row shows only some. */
interface Whole { visits: number; from: string }

/** What the person said before about some of the visits. An answer stays with its kind
 * of device, source or page in any row. No report says which device opened which page,
 * so visits that can be confirmed readers are only named, and the row asks about them. */
function Earlier({ earlier, id, asks, whole }: { earlier: NonNullable<Answering["earlier"]>; id: string; asks: boolean; whole?: Whole }) {
  const all = whole ? `Of its ${countVisits(whole.visits)} since ${formatSeriesDate(whole.from)}, ` : "";
  const daysOf = (answers: typeof earlier) => {
    const days = [...new Set(answers.flatMap(({ on }) => on ?? []))].sort();
    return days.length > 0 ? ` on ${listed(days.map((day) => formatSeriesDate(day)))}` : "";
  };
  const said = (verdict: "bot" | "people") => {
    const answers = earlier.filter((answer) => answer.verdict === verdict && answer.visits > 0);
    const visits = answers.reduce((sum, answer) => sum + answer.visits, 0);
    return visits > 0 && `${all ? `${all}you` : "You"} called ${formatInt(visits)}${all ? "" : " of these visits"} ${verdict === "bot" ? "a bot" : "real people"}${daysOf(answers)}, and ${visits === 1 ? "it counts" : "they count"} as ${verdict === "bot" ? "a bot" : "people"}.`;
  };
  const open = earlier.filter((answer) => answer.unsure);
  const unsure = open.reduce((sum, answer) => sum + (answer.unsure ?? 0), 0);
  return (
    <p id={id} className="m-0 w-full max-w-prose text-sm leading-relaxed text-foreground" data-bot-earlier="">
      {[said("people"), said("bot"),
        unsure > 0 && `${all}${formatInt(unsure)}${all ? "" : " of these visits"} can be ones that you called real people${daysOf(open)}. Google Analytics does not say which device opened which page or came from which source, so they count as unclear${asks ? " until you answer" : ""}.`].filter(Boolean).join(" ")}
    </p>
  );
}

/** The two answers, or the one that was given with the way back. An answer
 * belongs to what the person saw. The detection leaves out of it what can be
 * something else: then the person is asked again, about some of the visits or
 * about all of them. Those can lie between days that the answer covers, or on one
 * of them, so the sentences do not call them later visits. */
export function Reply({ name, answering, settled, outdated, onlyHere, leftAs = ", so they count as unclear", elsewhere, whole, offer, question, quiet = false }: {
  name: string;
  answering: Answering;
  /** The detection's report follows the answer. */
  settled: boolean;
  /** The visits that the answer does not cover. */
  outdated?: OutdatedCorrection;
  /** The visits that the answer covers in this row only. */
  onlyHere?: number;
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
  const isHere = onlyHere ? ` If ${formatInt(onlyHere)} of these visits come into another row later, it does not cover them there: the saved answer does not have a number for every kind of device, source and page in this row.` : "";
  const marked = given ? <><strong className="font-semibold text-foreground">{ANSWER[given].said}</strong>{on ? ` on ${formatSeriesDate(on)}` : ""}.</> : null;
  if (given && settled && !outdated) {
    return (
      <>
        <p role="status" className="m-0 flex flex-wrap items-center gap-x-3 gap-y-2 text-sm text-secondary-foreground" data-bot-answer="" data-bot-answered={given}>
          <span id={said}>{marked} The numbers on this page follow this answer.{isHere}</span>
          {answer ? undo : null}
        </p>
        {told}
      </>
    );
  }
  const left = given ? (
    <p id={said} className="m-0 w-full max-w-prose text-sm leading-relaxed text-secondary-foreground" data-bot-answer-outdated="">
      {marked} {settled && outdated
        ? `It does not cover ${countVisits(outdated.visits)}, the first on ${formatSeriesDate(outdated.from)}: ${outdated.tooLong ? "a saved answer has no room for so many days" : "they can be others than the visits you saw"}${leftAs}.${answer && !outdated.tooLong ? " A new answer covers them too." : ""}${isHere}`
        : "It does not cover these visits: they can be others than the visits you saw, so Notice shows its own answer again."}
    </p>
  ) : null;
  if (!answer) return <>{left}{told}</>;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2" data-bot-answer="">
      {left}
      {told}
      {question ? <span className="text-sm text-foreground">{question}</span> : null}
      <span className="flex flex-wrap gap-2">{outdated?.tooLong ? null : buttons}{given || told ? undo : null}</span>
      {elsewhere ? (
        <span id={also} className="text-xs text-muted-foreground" data-bot-answer-also="">
          An answer also counts for {countVisits(elsewhere.visits)} on {elsewhere.from === elsewhere.to ? "" : "other days, "}{dayRange(elsewhere.from, elsewhere.to)}.
        </span>
      ) : null}
    </div>
  );
}
