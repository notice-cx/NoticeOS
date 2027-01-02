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
  earlier?: readonly { verdict: "bot" | "people"; visits: number; unseen?: number; unsure?: number; on: string | null }[];
  /** With null it takes back `given`, or without one those of `earlier`. Absent for somebody who may read this product and not change it. */
  answer?: (next: FindingDecision | null) => void;
}

const ANSWER = {
  dismissed: { Icon: UserRound, ask: "These are real people", said: "Marked as real people" },
  marked: { Icon: Bot, ask: "This is a bot", said: "Marked as a bot" },
} as const;

/** All visits of a row and their first day, when the row shows only some. */
interface Whole { visits: number; from: string }

/** What the person said before about some of the visits: "real people" about any row, and
 * "a bot" about other days of this one. No report says which device opened which page, so
 * visits that can be confirmed readers are only named, and the row asks about them. */
function Earlier({ earlier, id, asks, whole }: { earlier: NonNullable<Answering["earlier"]>; id: string; asks: boolean; whole?: Whole }) {
  const all = whole ? `Of its ${countVisits(whole.visits)} since ${formatSeriesDate(whole.from)}, ` : "";
  const daysOf = (answers: typeof earlier) => {
    const days = [...new Set(answers.flatMap(({ on }) => on ?? []))].sort();
    return days.length > 0 ? ` on ${listed(days.map((day) => formatSeriesDate(day)))}` : "";
  };
  const said = (verdict: "bot" | "people") => {
    const answers = earlier.filter((answer) => answer.verdict === verdict && answer.visits > 0);
    const unseen = answers.reduce((sum, answer) => sum + (answer.unseen ?? 0), 0);
    const visits = answers.reduce((sum, answer) => sum + answer.visits, 0) - unseen;
    const [called, as] = verdict === "bot" ? ["a bot", "a bot"] : ["real people", "people"];
    // Nobody called these anything, so the sentence does not say so.
    if (visits === 0) return unseen > 0 && `${all}${formatInt(unseen)}${all ? "" : " of these visits"} ${unseen === 1 ? "counts" : "count"} as ${as}, because Notice cannot tell ${unseen === 1 ? "it" : "them"} apart from visits that you called ${called}${daysOf(answers)}.`;
    const others = unseen > 0 ? ` So ${unseen === 1 ? "does 1 other" : `do ${formatInt(unseen)} others`} that Notice cannot tell apart from ${visits === 1 ? "it" : "them"}.` : "";
    return `${all ? `${all}you` : "You"} called ${formatInt(visits)}${all ? "" : " of these visits"} ${called}${daysOf(answers.filter((answer) => answer.visits > (answer.unseen ?? 0)))}, and ${visits === 1 ? "it counts" : "they count"} as ${as}.${others}`;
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

/** What one press takes back when the row has no answer of its own: every "real people"
 * about another row that decides some of its visits, in all rows. */
function TakesBack({ earlier, id }: { earlier: NonNullable<Answering["earlier"]>; id: string }) {
  const days = [...new Set(earlier.flatMap(({ on }) => on ?? []))].sort().map((day) => formatSeriesDate(day));
  return <span id={id} className="text-xs text-muted-foreground" data-bot-takes-back="">Undo takes back “{ANSWER.dismissed.ask}” ({earlier.length} times{days.length > 0 ? `, on ${listed(days)}` : ""}), here and in every other row.</span>;
}

/** The two answers, or the one that was given with the way back. An answer
 * belongs to what the person saw. The detection leaves out of it what can be
 * something else: then the person is asked again, about some of the visits or
 * about all of them. Those can lie between days that the answer covers, or on one
 * of them, so the sentences do not call them later visits. */
export function Reply({ name, answering, settled, follows = false, outdated, onlyHere, joined, leftAs = ", so they count as unclear", elsewhere, whole, offer, question, quiet = false }: {
  name: string;
  answering: Answering;
  /** The detection's report follows the answer. */
  settled: boolean;
  /** The answer was given about another row. */
  follows?: boolean;
  /** The visits that the answer does not cover. */
  outdated?: OutdatedCorrection;
  /** The visits that "real people" covers in this row only. */
  onlyHere?: number;
  /** The visits that this row has got since then on the days that the person saw. */
  joined?: number;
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
  const back = useId();
  // Safari does not focus a button that is clicked, and the keyboard's place is
  // kept from there once the button has given way to the other ones.
  const press = (next: FindingDecision | null) => ({ currentTarget }: MouseEvent<HTMLButtonElement>) => { currentTarget.focus(); answer?.(next); };
  const buttons = offer.map((next) => {
    const { Icon, ask } = ANSWER[next];
    return <Button key={next} type="button" variant="outline" size="sm" className={cn(quiet && "bg-transparent font-normal text-secondary-foreground shadow-none")} aria-label={`${ask}: ${name}`} aria-describedby={elsewhere ? also : undefined} onClick={press(next)}><Icon aria-hidden />{ask}</Button>;
  });
  const isSeveral = !given && earlier.length > 1;
  const undo = <Button type="button" variant="outline" size="sm" aria-label={isSeveral ? `Undo ${earlier.length} answers about ${name}` : `Undo the ${given ? "" : "earlier "}answer about ${name}`}
    aria-describedby={given ? said : isSeveral ? `${before} ${back}` : before} onClick={press(null)}><Undo2 aria-hidden />{isSeveral ? `Undo ${earlier.length} answers` : "Undo"}</Button>;
  const told = earlier.length > 0 ? <Earlier id={before} earlier={earlier} asks={given === null && answer !== undefined} whole={whole} /> : null;
  const isMore = joined ? ` On the days that you saw, this row now has ${formatInt(joined)} more visits than then. They count as people too, because Notice cannot tell them apart.` : "";
  const isHere = onlyHere ? ` If ${formatInt(onlyHere)} of these visits come into another row later, it does not cover them there: the saved answer does not have a number for every kind of device, source and page in this row.` : "";
  const marked = given ? <><strong className="font-semibold text-foreground">{follows ? "Counted as real people" : ANSWER[given].said}</strong>{follows ? ", as in your answer about another row" : ""}{on ? ` on ${formatSeriesDate(on)}` : ""}.</> : null;
  if (given && settled && !outdated) {
    return (
      <>
        <p role="status" className="m-0 flex flex-wrap items-center gap-x-3 gap-y-2 text-sm text-secondary-foreground" data-bot-answer="" data-bot-answered={given}>
          <span id={said}>{marked} The numbers on this page follow this answer.{isMore}{isHere}</span>
          {answer ? undo : null}
        </p>
        {told}
      </>
    );
  }
  const noRoom = outdated?.noRoom ?? 0;
  // A new answer would leave out the same visits.
  const isFull = outdated !== undefined && noRoom >= outdated.visits;
  const why = isFull ? "a saved answer has no room for them" : "they can be others than the visits you saw";
  const uncovered = outdated && `It does not cover ${countVisits(outdated.visits)}, the first on ${formatSeriesDate(outdated.from)}`;
  const left = given ? (
    <p id={said} className="m-0 w-full max-w-prose text-sm leading-relaxed text-secondary-foreground" data-bot-answer-outdated="">
      {marked} {!settled || !uncovered ? `It does not cover these visits: ${why}, so Notice shows its own answer again.`
        : noRoom > 0 && !isFull
          ? `${uncovered}${leftAs}. A saved answer has no room for ${formatInt(noRoom)} of them. The rest can be others than the visits you saw${answer ? ", and a new answer covers those" : ""}.${isMore}${isHere}`
          : `${uncovered}: ${why}${leftAs}.${answer && !isFull ? " A new answer covers them too." : ""}${isMore}${isHere}`}
    </p>
  ) : null;
  if (!answer) return <>{left}{told}</>;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2" data-bot-answer="">
      {left}
      {told}
      {question ? <span className="text-sm text-foreground">{question}</span> : null}
      <span className="flex flex-wrap gap-2">{isFull ? null : buttons}{given || told ? undo : null}</span>
      {isSeveral ? <TakesBack id={back} earlier={earlier} /> : null}
      {elsewhere ? (
        <span id={also} className="text-xs text-muted-foreground" data-bot-answer-also="">
          An answer also counts for {countVisits(elsewhere.visits)} on {elsewhere.from === elsewhere.to ? "" : "other days, "}{dayRange(elsewhere.from, elsewhere.to)}.
        </span>
      ) : null}
    </div>
  );
}
