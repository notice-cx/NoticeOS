import { Bot, ChevronRight, Undo2, UserRound } from "lucide-react";
import { useId, useState, type MouseEvent, type ReactNode } from "react";
import { flushSync } from "react-dom";
import type { BotCrowd, BotEvidence, BotGroup } from "@noticeos/contract/bot-detector";
import type { FindingDecision } from "@/hooks/useFindingDecisions";
import { isFixable, mayGetRule, noRuleReason } from "@/lib/bot-fix-task";
import { SectionLabel } from "@/components/surface/SectionLabel";
import { Button } from "@/components/ui/button";
import { formatInt, formatSeriesDate } from "@/lib/format";
import { cn } from "@/lib/utils";
import { CERTAINTY_WORD, countVisits, dayList, dayRange, leaningWord, whenItCame, whereItWent } from "./bot-figures";
import { Certainty, DecidedMark } from "./BotMarks";

/** A person's answer about one group or crowd. */
export interface Answering {
  /** `marked`: a bot. `dismissed`: real people. */
  given: FindingDecision | null;
  /** The day it was saved, once the store has it. */
  on: string | null;
  /** Absent for somebody who may read this product and not change it. */
  answer?: (next: FindingDecision | null) => void;
}

/** The columns of a wide list; a narrow one stacks them. */
const COLUMNS = "@3xl:grid @3xl:grid-cols-[minmax(0,1.6fr)_minmax(0,1.15fr)_8rem_6rem_7.5rem] @3xl:gap-x-6";

export function BotSection({ title, caption, children, id }: { title: string; caption?: ReactNode; children: ReactNode; id?: string }) {
  return (
    <section id={id} className="flex min-w-0 scroll-mt-4 flex-col gap-3" data-bot-section={title}>
      <SectionLabel title={title} caption={caption} />
      {children}
    </section>
  );
}

export function RowHeadings() {
  return (
    <div aria-hidden className={cn("hidden pb-2 text-xs text-muted-foreground", COLUMNS)}>
      <span className="ps-7.5">Who</span><span>When and where</span><span>How sure</span><span className="text-right">Visits</span>
    </div>
  );
}

/** Rows, the first few open to view and the rest behind one line that says
 * what they add up to. */
export function RowList<T>({ items, first, always, row, rest }: {
  items: readonly T[];
  first: number;
  /** A row that is never behind the line. */
  always: (item: T) => boolean;
  row: (item: T) => ReactNode;
  /** The line for those not shown. */
  rest: (hidden: readonly T[]) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const others = items.filter((item, index) => index >= first && !always(item));
  // One more row costs less than a line about one row.
  const hidden = others.length > 1 ? others : [];
  const shown = items.filter((item) => !hidden.includes(item));
  return (
    <div className="border-b border-border">
      <ul className="m-0 list-none p-0">{shown.map(row)}</ul>
      {hidden.length > 0 ? (
        <>
          <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}
            className="flex w-full items-center gap-4 border-t border-border py-3.5 text-start text-sm text-secondary-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring max-sm:min-h-11">
            <ChevronRight aria-hidden className={cn("-me-1.5 size-4 shrink-0 text-muted-foreground motion-safe:transition-transform", open && "rotate-90")} />
            <span className="min-w-0 flex-1">{rest(hidden)}</span>
            <span className="shrink-0 text-xs text-muted-foreground">{open ? "Hide" : "Show"}</span>
          </button>
          <ul id={id} hidden={!open} className="m-0 list-none p-0 @3xl:ps-6.5">{open ? hidden.map(row) : null}</ul>
        </>
      ) : null}
    </div>
  );
}

function Row({ name, why, when, where, sure, visits, action, children, details, detailsLabel }: {
  name: string;
  why: ReactNode;
  when: string;
  where?: string;
  sure: ReactNode;
  visits: string;
  action?: ReactNode;
  /** Always visible under the row. */
  children?: ReactNode;
  details: ReactNode;
  /** What opening the row shows, for its accessible name. */
  detailsLabel: string;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <li className="border-t border-border py-4" data-bot-row={name}>
      <div className={cn("flex flex-col gap-2 @3xl:items-center", COLUMNS)}>
        <div className="flex min-w-0 items-start gap-1.5">
          <button type="button" aria-expanded={open} aria-controls={id} aria-label={`${detailsLabel}: ${name}`} onClick={() => setOpen(!open)}
            className="-my-1 -ms-1 grid size-7 shrink-0 place-items-center rounded-control text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring max-sm:-my-3 max-sm:-ms-3 max-sm:size-11">
            <ChevronRight aria-hidden className={cn("size-4 motion-safe:transition-transform", open && "rotate-90")} />
          </button>
          <div className="min-w-0 flex-1">
            <div className="flex items-baseline justify-between gap-4">
              <h3 className="m-0 text-sm font-semibold text-foreground wrap-anywhere">{name}</h3>
              <span aria-hidden className="shrink-0 text-sm font-semibold tabular-nums @3xl:hidden">{visits}</span>
            </div>
            <p className="m-0 mt-1 text-sm leading-relaxed text-secondary-foreground wrap-anywhere">{why}</p>
          </div>
        </div>
        <div className="flex min-w-0 flex-col gap-0.5 text-xs leading-relaxed text-muted-foreground @max-3xl:sm:ps-7.5 max-sm:ps-9.5">
          <span>{when}</span>
          {where ? <span className="wrap-anywhere">{where}</span> : null}
        </div>
        <div className="contents @max-3xl:flex @max-3xl:min-h-7.5 @max-3xl:flex-wrap @max-3xl:items-center @max-3xl:justify-between @max-3xl:gap-3 @max-3xl:sm:ps-7.5 max-sm:ps-9.5">
          <div>{sure}</div>
          <div className="text-right text-sm font-semibold tabular-nums @max-3xl:sr-only">
            <span className="sr-only">Visits: </span>{visits}
          </div>
          <div className="flex justify-end empty:hidden">{action}</div>
        </div>
      </div>
      {children ? <div className="ps-7.5 pt-3 max-sm:ps-9.5">{children}</div> : null}
      <div id={id} hidden={!open} className="ps-7.5 pt-5 max-sm:ps-0">{open ? details : null}</div>
    </li>
  );
}

const ANSWER = {
  dismissed: { Icon: UserRound, ask: "These are real people", said: "Marked as real people" },
  marked: { Icon: Bot, ask: "This is a bot", said: "Marked as a bot" },
} as const;

/** The two answers, or the one that was given with the way back. An answer
 * belongs to what the person saw: once the detection finds that the visits have
 * changed, it no longer applies it, and the person is asked again. */
function Answer({ name, answering, settled, offer, question, quiet = false }: {
  name: string;
  answering: Answering;
  /** The detection's report follows the answer. */
  settled: boolean;
  offer: readonly FindingDecision[];
  question?: string;
  /** Beside an action that matters more. */
  quiet?: boolean;
}) {
  const { given, on, answer } = answering;
  const said = useId();
  const press = (next: FindingDecision | null) => ({ currentTarget: pressed }: MouseEvent<HTMLButtonElement>) => {
    const row = pressed.closest("[data-bot-row]");
    flushSync(() => answer?.(next));
    // The pressed button gives way to the ones that answer it, and takes the
    // keyboard's place with it unless they are focused here.
    if (!pressed.isConnected) (row?.querySelector<HTMLElement>("[data-bot-answer] button") ?? row?.querySelector("button"))?.focus();
  };
  if (given && settled) {
    return (
      <p role="status" className="m-0 flex flex-wrap items-center gap-x-3 gap-y-2 text-sm text-secondary-foreground" data-bot-answer="" data-bot-answered={given}>
        <span id={said}><strong className="font-semibold text-foreground">{ANSWER[given].said}</strong>{on ? ` on ${formatSeriesDate(on)}` : ""}. The numbers on this page follow this answer.</span>
        {answer ? <Button type="button" variant="outline" size="sm" aria-label={`Undo the answer about ${name}`} aria-describedby={said} onClick={press(null)}><Undo2 aria-hidden />Undo</Button> : null}
      </p>
    );
  }
  const outdated = given ? (
    <p className="m-0 w-full max-w-prose text-sm leading-relaxed text-secondary-foreground" data-bot-answer-outdated="">
      <strong className="font-semibold text-foreground">{ANSWER[given].said}</strong>{on ? ` on ${formatSeriesDate(on)}` : ""}. These visits have changed since, so Notice shows its own answer again.
    </p>
  ) : null;
  if (!answer) return outdated;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2" data-bot-answer="">
      {outdated}
      {question ? <span className="text-sm text-foreground">{question}</span> : null}
      <span className="flex flex-wrap gap-2">
        {offer.map((next) => {
          const { Icon, ask } = ANSWER[next];
          return <Button key={next} type="button" variant="outline" size="sm" className={cn(quiet && "bg-transparent font-normal text-secondary-foreground shadow-none")} aria-label={`${ask}: ${name}`} onClick={press(next)}><Icon aria-hidden />{ask}</Button>;
        })}
      </span>
    </div>
  );
}

function Facts({ title, facts, numbered = false }: { title: string; facts: readonly BotEvidence[]; numbered?: boolean }) {
  if (facts.length === 0) return null;
  const List = numbered ? "ol" : "ul";
  return (
    <div>
      <h4 className="m-0 text-sm font-semibold text-foreground">{title}</h4>
      <List className="m-0 mt-3 flex list-none flex-col gap-3 p-0">
        {facts.map((fact, index) => (
          <li key={`${fact.sign}-${index}`} className="flex gap-3 text-sm leading-relaxed">
            <span aria-hidden className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full bg-muted text-micro font-semibold tabular-nums text-secondary-foreground">{numbered ? index + 1 : "·"}</span>
            <span className="min-w-0 wrap-anywhere">
              <span className="font-medium text-foreground">{fact.text}</span>
              {fact.detail ? <span className="text-secondary-foreground"> {fact.detail}</span> : null}
              <span className="mt-0.5 block text-xs text-muted-foreground">
                {fact.concluded ? `Notice compared two reports: ${fact.reports.join(", ")}` : `From ${fact.reports.join(", ")}`}
              </span>
            </span>
          </li>
        ))}
      </List>
    </div>
  );
}

function Plain({ title, lines }: { title: string; lines: readonly string[] }) {
  if (lines.length === 0) return null;
  return (
    <div>
      <h4 className="m-0 text-sm font-semibold text-foreground">{title}</h4>
      {lines.map((line) => <p key={line} className="m-0 mt-2 text-sm leading-relaxed text-secondary-foreground wrap-anywhere">{line}</p>)}
    </div>
  );
}

function Evidence({ title, evidence, missing }: { title: string; evidence: readonly BotEvidence[]; missing: readonly string[] }) {
  return (
    <>
      <Facts numbered title={title} facts={evidence.filter((fact) => fact.weight !== "context")} />
      <Facts title="Good to know, but no proof" facts={evidence.filter((fact) => fact.weight === "context")} />
      <Plain title="What Notice cannot see" lines={missing} />
    </>
  );
}

function Technical({ group }: { group: BotGroup }) {
  const { technical } = group;
  const rows: [string, string[]][] = [
    ["Browser", technical.browsers],
    ["Browser version", technical.versions],
    ["Operating system", technical.operatingSystems],
    ["Screen", technical.screens],
    ["Language", technical.languages],
    ["Channel", technical.channels],
    ["Pages per visit", technical.pagesPerVisit === null ? [] : [technical.pagesPerVisit.toFixed(2)]],
    ["Engaged visits", technical.engagedShare === null ? [] : [`${(technical.engagedShare * 100).toFixed(1)}%`]],
    ["Seconds per visit", technical.secondsPerVisit === null ? [] : [technical.secondsPerVisit.toFixed(1)]],
  ];
  return (
    <details className="group/technical">
      <summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 rounded-control text-sm font-semibold text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring max-sm:min-h-11 [&::-webkit-details-marker]:hidden">
        <ChevronRight aria-hidden className="size-4 text-muted-foreground group-open/technical:rotate-90 motion-safe:transition-transform" />Technical details
      </summary>
      <dl className="m-0 mt-3 grid grid-cols-[8.5rem_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-xs">
        {rows.map(([label, values]) => (
          <div key={label} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="m-0 font-mono text-secondary-foreground wrap-anywhere">{values.length > 0 ? values.join(", ") : "Not known"}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

function Pages({ group }: { group: BotGroup }) {
  const { pages } = group;
  // Only a group that came on its own days has a usual number to compare with.
  const compared = pages.sections.some((part) => part.usual !== null);
  return (
    <div>
      <h4 className="m-0 text-sm font-semibold text-foreground">{pages.basis === "concluded" ? "Pages it probably visited" : "Pages it visited"}</h4>
      {pages.sections.length > 0 ? (
        <table className="mt-3 w-full max-w-md border-collapse text-xs tabular-nums">
          <thead>
            <tr className="text-muted-foreground">
              <th scope="col" className="pb-1.5 pe-4 text-start font-normal">Section</th>
              {compared ? <th scope="col" className="pb-1.5 pe-4 text-end font-normal">Usual visits</th> : null}
              <th scope="col" className="pb-1.5 text-end font-normal">{compared ? "Visits then" : "Visits"}</th>
            </tr>
          </thead>
          <tbody>
            {pages.sections.map((part) => (
              <tr key={part.section} className="align-baseline">
                <th scope="row" className="py-1 pe-4 text-start font-medium text-foreground wrap-anywhere">{part.section}</th>
                {compared ? <td className="py-1 pe-4 text-end text-secondary-foreground">{part.usual === null ? "Not known" : formatInt(part.usual)}</td> : null}
                <td className="py-1 text-end font-semibold text-foreground">{formatInt(part.visits)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      <p className="m-0 mt-3 text-xs leading-relaxed text-muted-foreground wrap-anywhere">{pages.text}</p>
      {pages.examples.length > 0 ? (
        <ul aria-label="Example pages" className="m-0 mt-3 flex list-none flex-col gap-1 p-0 text-xs text-secondary-foreground">
          {pages.examples.map((example) => <li key={example.page} className="wrap-anywhere"><span dir="auto">{example.page}</span> <span className="text-muted-foreground">· {countVisits(example.visits)}</span></li>)}
        </ul>
      ) : null}
    </div>
  );
}

export function GroupRow({ group, from, to, reportDays, visits, answering, action }: {
  group: BotGroup;
  from: string;
  to: string;
  /** Days the report could have listed it on. */
  reportDays: number;
  visits: number;
  answering: Answering;
  action?: ReactNode;
}) {
  const found = group.corrected?.from ?? group.verdict;
  const settled = group.corrected !== undefined;
  const reply = { name: group.name, answering, settled };
  // Notice has said that a likely bot is one, so the row asks only for the
  // correction, and the evidence stands before the other answer. An unclear
  // group asks for both, and so does one whose earlier answer no longer holds.
  const onlyCorrects = answering.given === null && found === "bot";
  const title = group.certainty && !settled ? `Why Notice is ${CERTAINTY_WORD[group.certainty].toLowerCase()}` : "What Notice saw";
  return (
    <Row
      name={group.name}
      why={group.why}
      when={whenItCame(group, from, to, reportDays)}
      where={whereItWent(group.pages)}
      sure={settled ? <DecidedMark /> : <Certainty level={group.certainty} word={group.verdict === "unclear" ? leaningWord(group.leaning) : undefined} />}
      visits={formatInt(visits)}
      action={action}
      detailsLabel="Evidence"
      details={
        <div className="grid gap-x-12 gap-y-7 @3xl:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
          {group.visits > visits ? (
            <p className="m-0 text-xs text-muted-foreground @3xl:col-span-2">From all its {countVisits(group.visits)}, {dayRange(group.firstSeen, group.lastSeen)}.</p>
          ) : null}
          <div className="flex min-w-0 flex-col gap-6">
            <Evidence title={title} evidence={group.evidence} missing={group.missing} />
            {onlyCorrects ? <Answer {...reply} offer={["marked"]} question="Can you confirm it?" /> : null}
          </div>
          <div className="flex min-w-0 flex-col gap-6">
            <Pages group={group} />
            <Plain title="Is it still coming?" lines={[group.status.text,
              ...(group.provisionalDates.length > 0 ? [`Google Analytics is still counting ${dayList(group.provisionalDates)}.`] : [])]} />
            {group.verdict !== "bot" ? null : isFixable(group)
              ? <Plain title="The rule that would leave it out" lines={[group.fix.text, group.fix.affected]} />
              : mayGetRule(group)
                ? <Plain title="A rule can still follow" lines={[`${noRuleReason(group)} Google Analytics is still counting ${dayList(group.provisionalDates)}, and after that Notice checks again.`]} />
                : <Plain title="Why Notice offers no rule" lines={[noRuleReason(group)]} />}
            <Technical group={group} />
          </div>
        </div>
      }
    >
      {!answering.answer && !answering.given ? null
        : <Answer {...reply} offer={onlyCorrects ? ["dismissed"] : ["dismissed", "marked"]} quiet={onlyCorrects} />}
    </Row>
  );
}

export function CrowdRow({ crowd, answering }: { crowd: BotCrowd; answering: Answering }) {
  const settled = crowd.corrected !== undefined;
  const found = crowd.corrected?.from ?? crowd.verdict;
  const usual = `Usually ${crowd.usual === 0 ? "none" : countVisits(crowd.usual)}`;
  return (
    <Row
      name={crowd.title}
      why={crowd.why}
      // A busy day's title already names its days.
      when={crowd.kind === "busy-days" ? usual : dayRange(crowd.from, crowd.to)}
      where={crowd.kind === "busy-days" ? undefined : usual}
      sure={settled ? <DecidedMark /> : <Certainty level={crowd.certainty} word={crowd.verdict === "unclear" ? leaningWord(crowd.leaning) : undefined} />}
      visits={formatInt(crowd.visits)}
      detailsLabel="Evidence"
      details={
        <div className="flex max-w-3xl flex-col gap-6">
          <Evidence title={found === "people" ? "Why these look like people" : "What Notice saw"} evidence={crowd.evidence} missing={crowd.missing} />
          {crowd.provisional ? <p className="m-0 text-sm text-secondary-foreground">Google Analytics was still counting some of these days.</p> : null}
        </div>
      }
    >
      {!answering.answer && !answering.given ? null
        : <Answer name={crowd.title} answering={answering} settled={settled}
            offer={found === "people" && answering.given !== "dismissed" ? ["marked"] : ["dismissed", "marked"]} />}
    </Row>
  );
}
