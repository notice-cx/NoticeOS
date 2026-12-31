import { ArrowRight, CircleCheck, CircleHelp, Clock, RotateCcw } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { BOT_MIN_VISITS_FOR_SHARE, applyBotCorrections, summarizeBotReport, type BotCrowd, type BotGroup, type BotNote, type BotReport } from "@noticeos/contract/bot-detector";
import type { AssetDetailFor } from "@shared/asset-detail-views";
import { botAnswer, botCorrections, botDecisionKey, botPageDays, type BotAnswer, type BotParts } from "@shared/bot-detector";
import type { SurfaceAnnotation } from "@shared/surface";
import { HandoffTaskBadge } from "@/components/HandoffTaskBadge";
import { TaskComposer } from "@/components/TaskComposer";
import { HeroChart, type HeroCallout, type HeroSeries } from "@/components/surface/HeroChart";
import { Button } from "@/components/ui/button";
import { useDecisionWriters } from "@/hooks/useDecisionWriters";
import { useFindingDecisions } from "@/hooks/useFindingDecisions";
import { useCanEditWorkspace } from "@/lib/browser-context";
import { botFixHandoff, isFixable, type FixableBot } from "@/lib/bot-fix-task";
import { formatInt, formatSeriesDate } from "@/lib/format";
import { findingEvidenceUrl, taskHandoffPrefill } from "@/lib/task-handoff";
import { cn } from "@/lib/utils";
import { BotFixSheet } from "./BotFixSheet";
import { PART, PartKey, ShareStrip, SplitBar, type Part } from "./BotMarks";
import { BotSection, CrowdRow, GroupRow, RowHeadings, RowList, type Answering } from "./BotRows";
import {
  answerDays, botHeadline, burstSentence, ceilPercent, countVisits, countingFrom, dayRange, floorPercent, roundPercent, upToPeople,
} from "./bot-figures";
import { botFixes, type BotFixed } from "./bot-fixes";
import { ReportSourceNext } from "./ReportSourceNext";
import { chartDay } from "./shared";

const DAY_MS = 86_400_000;
const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0);

/**
 * The Bot Detector tab answers one question: how many of this site's visits
 * look automated. The answer stands first with its one action, then the split
 * and the days, and then every group with its evidence. The verdicts are the
 * saved report's; a person's answers are laid over them here, so a press shows
 * at once.
 */
export function BotDetectorTab({ data, nowMs }: { data: AssetDetailFor<"bot-detector">; nowMs: number }) {
  const reading = data.botReading;
  if (!reading || reading.report.state === "not-collected") {
    return (
      <Opening eyebrow="Google Analytics visits" title="Nothing to check yet"
        text="Bot Detector reads the visits that Google Analytics counts. It has not analyzed any for this product yet."
        action={<ReportSourceNext report="audience" assetTab="bot-detector" data={data} nowMs={nowMs} />} />
    );
  }
  return <Reading key={data.asset.id} data={data} saved={reading.report} analyzedAt={reading.analyzedAt} />;
}

function Opening({ eyebrow, title, text, action, aside }: {
  eyebrow: ReactNode;
  title: string;
  text: ReactNode;
  action?: ReactNode;
  aside?: ReactNode;
}) {
  return (
    <section data-surface-hero="" aria-labelledby="bot-answer" className={cn("grid gap-x-12 gap-y-6 pt-2", aside && "@3xl:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]")}>
      <div className="min-w-0">
        <p className="m-0 text-sm font-medium text-muted-foreground">{eyebrow}</p>
        <h2 id="bot-answer" className="m-0 mt-2 max-w-2xl text-balance text-display text-foreground max-sm:text-[2.1rem]">{title}</h2>
        <div className="mt-3 max-w-prose text-base leading-relaxed text-secondary-foreground wrap-anywhere">{text}</div>
        {action ? <div className="mt-5 flex flex-wrap items-center gap-x-4 gap-y-3">{action}</div> : null}
      </div>
      {aside}
    </section>
  );
}

function Reading({ data, saved, analyzedAt }: { data: AssetDetailFor<"bot-detector">; saved: BotReport; analyzedAt: string }) {
  const { asset, osTimeZone } = data;
  const canEdit = useCanEditWorkspace();
  const decisions = useFindingDecisions(data.decisions, useDecisionWriters(asset.id).decideFinding, "Not saved. Your answer is unchanged.");
  const answered = JSON.stringify(botCorrections(decisions.current));
  const report = useMemo(() => applyBotCorrections(saved, JSON.parse(answered) as ReturnType<typeof botCorrections>), [saved, answered]);
  const answer = useMemo(() => botAnswer(report), [report]);
  const fixes = useMemo(() => botFixes(report, data.handoffTasks, data.annotations.items, osTimeZone),
    [report, data.handoffTasks, data.annotations.items, osTimeZone]);
  // The bot whose fix is on screen, and whether the task form took its place.
  const [fixing, setFixing] = useState<{ bot: FixableBot; form: boolean } | null>(null);
  const [filed, setFiled] = useState<Record<string, string>>({});

  const window = botPageDays(report);
  const answering = (id: string): Answering => {
    const key = botDecisionKey(id);
    const stored = data.decisions.find((decision) => decision.kind === "finding" && decision.key === key);
    return {
      given: decisions.decisionOf(key),
      on: stored ? chartDay(stored.updatedAt, osTimeZone) : null,
      answer: canEdit ? (next) => decisions.decide(key, next) : undefined,
    };
  };
  const site = useMemo(() => ({ id: asset.id, name: asset.displayName }), [asset.id, asset.displayName]);
  const evidenceUrl = useMemo(() => {
    const page = findingEvidenceUrl(asset.id);
    return page ? `${page}/bot-detector` : undefined;
  }, [asset.id]);

  /** A bot with a rule that nobody works on and no newer fix has answered. */
  const canFix = <T extends BotGroup>(group: T): group is T & FixableBot => {
    const done = fixes.fixed.find((fix) => fix.group?.id === group.id);
    return isFixable(group) && !filed[group.id] && !fixes.open.has(group.id)
      && (done ? done.result.state === "still-here" : group.status.state !== "gone");
  };
  const fixAction = (group: BotGroup): ReactNode => {
    const task = fixes.open.get(group.id);
    if (task) return <HandoffTaskBadge handoff={task} />;
    if (filed[group.id]) return <span className="text-xs text-muted-foreground">Task {filed[group.id]} created</span>;
    return canFix(group) ? (
      <Button type="button" variant="outline" size="sm" aria-label={`Fix this: ${group.name}`} onClick={() => setFixing({ bot: group, form: false })}>Fix this</Button>
    ) : null;
  };

  const from = answer.parts?.from ?? answer.from ?? window?.from ?? "";
  const to = answer.parts?.to ?? answer.to ?? window?.to ?? "";
  const current = summarizeBotReport(report, from, to);
  const listed = window ? summarizeBotReport(report, window.from, window.to) : current;
  const found = (group: BotGroup) => group.corrected?.from ?? group.verdict;
  const bots = current.groups.filter((group) => found(group) === "bot");
  const stillBots = current.groups.filter((group) => group.verdict === "bot");
  const unsure = current.groups.filter((group) => found(group) === "unclear");
  const inCurrent = new Set(current.groups.map((group) => group.id));
  const fixedIds = new Set(fixes.fixed.map((fix) => fix.group?.id));
  const earlier = listed.groups.filter((group) => found(group) === "bot" && !inCurrent.has(group.id) && !fixedIds.has(group.id));
  const unsureCrowds = listed.crowds.filter((crowd) => (crowd.corrected?.from ?? crowd.verdict) !== "people");
  const people = listed.crowds.filter((crowd) => (crowd.corrected?.from ?? crowd.verdict) === "people").sort((a, b) => b.visits - a.visits);
  // Safest rule first. Then the bot the answer names, so the button beside the
  // sentence never means another one, then the most visits.
  const named = (group: BotGroup): number => Number(group.id === answer.burst?.ref);
  const candidates = stillBots.filter(canFix).sort((a, b) =>
    Number(b.fix.safety === "safe") - Number(a.fix.safety === "safe") || named(b) - named(a) || b.fix.catches - a.fix.catches);
  // A crowd that a person called a bot counts among them.
  const [largest] = [
    ...stillBots.map((group) => ({ name: group.name, visits: group.visitsInRange })),
    ...current.crowds.filter((crowd) => crowd.verdict === "bot").map((crowd) => ({ name: crowd.title, visits: crowd.visits })),
  ].sort((a, b) => b.visits - a.visits);

  const groupRow = (group: BotGroup & { visitsInRange: number }, range = { from, to }) => (
    <GroupRow key={group.id} group={group} from={range.from} to={range.to} reportDays={report.days.filter((day) =>
      day.date >= range.from && day.date <= range.to && (day.basis === "devices" || group.kind === "page-crawl")).length}
      visits={group.visitsInRange} answering={answering(group.id)} action={group.verdict === "bot" ? fixAction(group) : undefined} />
  );
  const crowdRow = (crowd: BotCrowd) => <CrowdRow key={crowd.id} crowd={crowd} answering={answering(crowd.id)} />;

  return (
    <div className="@container flex flex-col gap-10" data-bot-detector={answer.state}>
      <Opening
        eyebrow={answerDays(answer) ?? "Google Analytics visits"}
        title={botHeadline(answer)}
        text={<AnswerText answer={answer} visits={listed.visits} />}
        aside={answer.state === "bots" ? <ShareStrip shares={answer.shares} className="self-end" /> : undefined}
        action={answer.state === "bots" ? <MainAction candidates={candidates} bots={[...stillBots].sort((a, b) => named(b) - named(a))} fixes={fixes.open} onFix={(bot) => setFixing({ bot, form: false })} /> : undefined}
      />

      {answer.parts && answer.state !== "few" ? <Figures parts={answer.parts} largest={largest} /> : null}

      {fixes.fixed.length > 0 ? (
        <BotSection title="After a fix">
          <ul className="m-0 list-none border-b border-border p-0">
            {fixes.fixed.map((fix) => (
              <FixedRow key={fix.task.taskId} fix={fix} action={fix.group && fix.result.state === "still-here" ? fixAction(fix.group) : undefined} />
            ))}
          </ul>
        </BotSection>
      ) : null}

      {window ? (
        <BotSection title="Visits a day" caption={dayRange(window.from, window.to)}>
          <DayChart report={report} split={answer.state !== "few"} from={window.from} to={window.to} fixes={fixes.fixed} site={asset.displayName} />
        </BotSection>
      ) : null}

      {bots.length > 0 ? (
        <BotSection title="What looks automated">
          <div>
            <RowHeadings />
            <RowList items={bots} first={3} row={(group) => groupRow(group)}
              rest={(hidden) => <><strong className="font-semibold text-foreground">{hidden.length} smaller bots</strong>, together {countVisits(sum(hidden.map((group) => group.visitsInRange)))}</>} />
          </div>
          {report.groupsNotListed.groups > 0 ? (
            <p className="m-0 text-xs text-muted-foreground">
              {formatInt(report.groupsNotListed.groups)} more {report.groupsNotListed.groups === 1 ? "group is" : "groups are"} too small to list, with {countVisits(report.groupsNotListed.visits)}{report.groupsNotListed.groups === 1 ? "" : " together"}. The numbers above include {report.groupsNotListed.groups === 1 ? "it" : "them"}.
            </p>
          ) : null}
        </BotSection>
      ) : null}

      {earlier.length > 0 && window ? (
        <BotSection title="Seen earlier" caption={`Not since ${formatSeriesDate(from)}`}>
          <RowList items={earlier} first={2}
            row={(group) => groupRow(group, window)}
            rest={(hidden) => <><strong className="font-semibold text-foreground">{hidden.length} more</strong>, together {countVisits(sum(hidden.map((group) => group.visitsInRange)))}</>} />
        </BotSection>
      ) : null}

      {unsure.length + unsureCrowds.length > 0 ? (
        <BotSection title="Not sure about these">
          <RowList<BotCrowd | (BotGroup & { visitsInRange: number })> items={[...unsure, ...unsureCrowds]} first={2}
            row={(item) => ("usual" in item ? crowdRow(item) : groupRow(item))}
            rest={(hidden) => <><strong className="font-semibold text-foreground">{hidden.length} more</strong>, together {countVisits(sum(hidden.map((item) => ("visitsInRange" in item ? item.visitsInRange : item.visits))))}</>} />
        </BotSection>
      ) : null}

      {people.length > 0 ? (
        <BotSection title="Busy, but people">
          <RowList items={people} first={2} row={crowdRow}
            rest={(hidden) => <><strong className="font-semibold text-foreground">{hidden.length} more busy {hidden.length === 1 ? "time" : "times"}</strong> that look like people</>} />
        </BotSection>
      ) : null}

      <BotSection title="How to read these numbers">
        <ul className="m-0 flex max-w-prose list-disc flex-col gap-1.5 ps-5 text-sm leading-relaxed text-secondary-foreground">
          <li>The visits come from Google Analytics' report about devices. That report counts more visits than the daily total on Growth, so the two do not have to match.</li>
          {report.missing.length > 0 ? (
            <li>
              {report.window ? `In all the days Notice read, ${dayRange(report.window.start, report.window.end)}:` : "In all the days Notice read:"}
              <ul className="m-0 mt-1 flex list-[circle] flex-col gap-1 ps-5">{report.missing.map((line) => <li key={line}>{line}</li>)}</ul>
            </li>
          ) : null}
          <li>Notice last analyzed these visits on {formatSeriesDate(chartDay(analyzedAt, osTimeZone))}. It never blocks a visit and changes nothing on your site.</li>
        </ul>
      </BotSection>

      {fixing && !fixing.form ? (
        <BotFixSheet group={fixing.bot} site={site} evidenceUrl={evidenceUrl} onClose={() => setFixing(null)} onCreate={() => setFixing({ ...fixing, form: true })} />
      ) : null}
      {fixing?.form ? (
        <TaskComposer open onClose={() => setFixing(null)} prefill={taskHandoffPrefill(botFixHandoff(fixing.bot, site, evidenceUrl))}
          onFiled={(created) => setFiled((before) => ({ ...before, [fixing.bot.id]: created.id }))} />
      ) : null}
    </div>
  );
}

/** What stands under the headline: the count behind it, and what explains it. */
function AnswerText({ answer, visits }: { answer: BotAnswer; visits: number }) {
  const { parts } = answer;
  if (answer.state === "few") {
    return (
      <p className="m-0">
        {visits > 0 ? `Google Analytics counted ${countVisits(visits)} in these days.` : "Google Analytics has no visits for these days."} Notice needs {formatInt(BOT_MIN_VISITS_FOR_SHARE)} to say how many look automated.
      </p>
    );
  }
  if (answer.state === "cannot-tell") {
    return <p className="m-0">Google Analytics has not described the devices behind these visits, and Notice needs them to tell bots from people. It answers after the first days that have them.</p>;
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
  const burst = burstSentence(answer);
  return (
    <>
      <p className="m-0">
        {parts && parts.bots > 0 ? `That is ${formatInt(parts.bots)} of ${countVisits(parts.visits)}. ` : ""}
        {parts ? `Up to ${ceilPercent(upToPeople(parts), parts.visits) ?? "almost all"} are people. ` : ""}
        {burst}
      </p>
      {parts && parts.cut.length > 0 ? (
        <p className="m-0 mt-2 text-sm text-muted-foreground">
          {parts.cut.map(formatSeriesDate).join(", ")} {parts.cut.length === 1 ? "is" : "are"} left out: Google Analytics cut {parts.cut.length === 1 ? "that report" : "those reports"} short.
        </p>
      ) : null}
      {answer.left ? (
        <p className="m-0 mt-2 text-sm text-muted-foreground">
          The largest bot, "{answer.left.name}", was last seen on {formatSeriesDate(answer.left.lastSeen)}. These numbers start the day after.
        </p>
      ) : null}
    </>
  );
}

/** One main action: the fix that keeps the most visits out, the work that is
 * under way, or why there is no safe rule. */
function MainAction({ candidates, bots, fixes, onFix }: {
  candidates: readonly FixableBot[];
  bots: readonly BotGroup[];
  fixes: ReadonlyMap<string, Parameters<typeof HandoffTaskBadge>[0]["handoff"]>;
  onFix: (bot: FixableBot) => void;
}) {
  const [next] = candidates;
  if (next) {
    return (
      <>
        <Button type="button" onClick={() => onFix(next)} data-bot-fix-this="">Fix this <ArrowRight aria-hidden /></Button>
        <span className="min-w-0 text-sm text-muted-foreground wrap-anywhere">Keeps "{next.name}" out of your numbers</span>
      </>
    );
  }
  const working = bots.find((bot) => fixes.get(bot.id));
  if (working) {
    return <span className="inline-flex flex-wrap items-center gap-2 text-sm text-secondary-foreground wrap-anywhere">A task to fix "{working.name}" is open <HandoffTaskBadge handoff={fixes.get(working.id) ?? null} /></span>;
  }
  const refused = bots.find((bot) => bot.fix.safety === "none");
  return refused ? <p className="m-0 max-w-prose text-sm leading-relaxed text-muted-foreground" data-bot-no-fix="">{refused.fix.text}</p> : null;
}

function Figure({ part, value, percent, children }: { part: Part; value: string; percent: string | null; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1" data-bot-figure={part}>
      <dt className="text-xs text-muted-foreground"><PartKey part={part} /></dt>
      <dd className="m-0 flex flex-wrap items-baseline gap-x-2.5 text-figure-sm tabular-nums text-foreground">
        {value}{percent ? <span className="text-sm font-medium tracking-normal text-muted-foreground">{percent}</span> : null}
      </dd>
      <dd className="m-0 text-xs leading-relaxed text-muted-foreground">{children}</dd>
    </div>
  );
}

function Figures({ parts, largest }: { parts: BotParts; largest?: { name: string; visits: number } }) {
  const { visits } = parts;
  return (
    <section aria-label="Who made the visits" className="flex flex-col gap-4">
      <SplitBar parts={parts} />
      <dl className="m-0 grid gap-x-8 gap-y-5 @lg:grid-cols-2 @4xl:grid-cols-4">
        <Figure part="people" value={`Up to ${formatInt(upToPeople(parts))}`} percent={ceilPercent(upToPeople(parts), visits)}>
          {formatInt(parts.people)} show no sign of a bot.{parts.notChecked > 0 ? " The rest are the visits that could not be checked." : ""}
        </Figure>
        <Figure part="notChecked" value={formatInt(parts.notChecked)} percent={parts.notChecked > 0 ? roundPercent(parts.notChecked, visits) : null}>
          {parts.notChecked > 0 ? "Google Analytics counts them without saying what device they came from." : "Google Analytics described the device of every visit."}
        </Figure>
        <Figure part="unclear" value={formatInt(parts.unclear)} percent={parts.unclear > 0 ? roundPercent(parts.unclear, visits) : null}>
          {parts.unclear > 0 ? "Something is odd, and people could still explain it." : "Nothing here is in doubt."}
        </Figure>
        <Figure part="bots" value={parts.bots > 0 ? `At least ${formatInt(parts.bots)}` : "None found"} percent={floorPercent(parts.bots, visits)}>
          {parts.bots > 0 && largest ? <span className="wrap-anywhere">"{largest.name}" made the most: {formatInt(largest.visits)}.</span> : "No visit shows clear signs of a bot."}
        </Figure>
      </dl>
    </section>
  );
}

const RESULT = {
  gone: { Icon: CircleCheck, word: "Gone", tone: "text-healthy" },
  "still-here": { Icon: RotateCcw, word: "Still there", tone: "text-warn" },
  "too-early": { Icon: Clock, word: "Too early to tell", tone: "text-muted-foreground" },
  unknown: { Icon: CircleHelp, word: "Not known", tone: "text-muted-foreground" },
} as const;

function FixedRow({ fix, action }: { fix: BotFixed; action?: ReactNode }) {
  const { result, task } = fix;
  const { Icon, word, tone } = RESULT[result.state];
  const side = (name: string, part: NonNullable<typeof result.before>) =>
    `${name}, ${dayRange(part.from, part.to)}: ${countVisits(part.visits)} in ${part.days} ${part.days === 1 ? "day" : "days"}`;
  const counting = result.provisionalDates;
  return (
    <li className="grid gap-x-6 gap-y-3 border-t border-border py-4 @3xl:grid-cols-[9rem_minmax(0,1.4fr)_minmax(0,1fr)_auto]" data-bot-fixed={result.state}>
      <span className="inline-flex h-6 w-fit items-center gap-1.5 text-sm font-semibold text-foreground"><Icon aria-hidden className={cn("size-4", tone)} />{word}</span>
      <div className="min-w-0">
        <h3 className="m-0 text-sm font-semibold text-foreground wrap-anywhere">{fix.group?.name ?? "A bot this report no longer lists"}</h3>
        <p className="m-0 mt-1 text-sm leading-relaxed text-secondary-foreground">{result.text}</p>
      </div>
      <div className="flex min-w-0 flex-col gap-0.5 text-xs leading-relaxed text-muted-foreground">
        <span>{fix.source === "release"
          ? `Live since ${formatSeriesDate(fix.on)}, the day of the release that names the task.`
          : `Task closed on ${formatSeriesDate(fix.on)}. No release names it, so Notice compares from that day.`}</span>
        {result.before ? <span>{side("Before", result.before)}</span> : null}
        {result.after ? <span>{side("After", result.after)}</span> : null}
        {counting.length > 0 ? <span>Google Analytics is still counting {dayRange(counting[0]!, counting.at(-1)!)}.</span> : null}
      </div>
      <div className="flex flex-wrap items-start gap-2">{action}<HandoffTaskBadge handoff={task} /></div>
    </li>
  );
}

/** The first sentence of a note stands out; the rest explains it. */
function callout(note: BotNote): HeroCallout {
  if (note.kind !== "crowd") return { from: note.date, to: note.to, title: `${dayRange(note.date, note.to)}:`, text: note.text };
  const [, title, text] = /^(.*?\.)\s+(.*)$/s.exec(note.text) ?? [null, note.text, ""];
  return { from: note.date, to: note.to, title: title!, text: text! };
}

const CHART_PARTS = ["people", "notChecked", "unclear", "bots"] as const satisfies readonly Part[];

function DayChart({ report, split, from, to, fixes, site }: {
  report: BotReport;
  /** False while there are too few visits to say what they are. */
  split: boolean;
  from: string;
  to: string;
  fixes: readonly BotFixed[];
  site: string;
}) {
  const days = report.days.filter((day) => day.date >= from && day.date <= to);
  const series: HeroSeries[] = split ? CHART_PARTS.map((part) => ({
    name: PART[part].name,
    colorClass: PART[part].ink,
    points: days.flatMap((day) => (day[part] === null ? [] : [{ t: day.date, v: day[part] }])),
  })) : [{ name: "Visits", colorClass: "text-muted-foreground", points: days.map((day) => ({ t: day.date, v: day.visits })) }];
  const provisionalFrom = countingFrom(days);
  const early = days.filter((day) => day.provisional && (provisionalFrom === null || day.date < provisionalFrom));
  const cut = days.filter((day) => day.truncated);
  const withoutDevices = days.filter((day) => day.basis === "pages");
  const inRange = report.notes.filter((note) => note.date <= to && note.to >= from);
  const notesByDate = Object.fromEntries(days.map((day) => [day.date, [
    ...inRange.filter((note) => note.date <= day.date && note.to >= day.date).map((note) => note.text),
    ...(day.basis === "pages" ? ["Google Analytics gave no device details for this day."] : []),
    ...(day.truncated ? ["Google Analytics cut this day's report, so there were more visits than this."] : []),
    ...(early.includes(day) ? ["Google Analytics was still counting this day when Notice read it."] : []),
  ].join(" ")]).filter(([, text]) => text));
  // The largest burst and the largest crowd: the two days that could be
  // mistaken for each other.
  const size = (note: BotNote) => {
    const inNote = (day: { date: string }) => day.date >= note.date && day.date <= note.to;
    const group = report.groups.find((entry) => entry.id === note.ref);
    return group ? sum(group.days.filter(inNote).map((day) => day.visits)) : report.crowds.find((entry) => entry.id === note.ref)?.visits ?? 0;
  };
  const largest = (notes: BotNote[]) => notes.sort((a, b) => size(b) - size(a)).slice(0, 1);
  const callouts = [
    ...largest(inRange.filter((note) => note.alert)),
    ...largest(inRange.filter((note) => note.kind === "crowd")),
  ].map(callout);
  const annotations: SurfaceAnnotation[] = fixes.filter((fix) => fix.on >= from && fix.on <= to)
    .map((fix) => ({ date: fix.on, label: "Fix went live", detail: `${fix.group?.name ?? "A bot"} · task ${fix.task.taskId}` }));
  const firstWithDevices = days.find((day) => day.basis === "devices")?.date;
  const unseen = withoutDevices.length === 0 ? null
    : !firstWithDevices ? "Google Analytics gave no device details for these days, so Notice could only look at the pages."
      : withoutDevices.every((day) => day.date < firstWithDevices)
        ? `Google Analytics gives device details from ${formatSeriesDate(firstWithDevices)}. For the days before, Notice could only look at the pages.`
        : `Google Analytics gave no device details for ${withoutDevices.length} of these days. There Notice could only look at the pages.`;
  return (
    <>
      <HeroChart
        series={series}
        variant="bars"
        stacked
        range={(Date.parse(to) - Date.parse(from)) / DAY_MS + 1}
        rangeShown
        end={to}
        height={280}
        format={formatInt}
        provisionalFrom={provisionalFrom}
        partialDates={[...cut, ...early].map((day) => day.date)}
        notesByDate={notesByDate}
        missingValue="Not known"
        annotations={annotations}
        callouts={callouts}
        ariaLabel={`Visits a day on ${site}${split ? ", split into people, could not be checked, unclear and likely bots" : ""}`}
      />
      {unseen ? <p className="m-0 text-xs leading-relaxed text-muted-foreground">{unseen}</p> : null}
    </>
  );
}
