import { CircleCheck, CircleHelp, Clock, RotateCcw } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { applyBotCorrections, summarizeBotReport, type BotCrowd, type BotGroup, type BotReport } from "@noticeos/contract/bot-detector";
import { botCorrections, botDecisionKey } from "@noticeos/contract/bot-corrections";
import type { AssetDetailFor } from "@shared/asset-detail-views";
import { botAnswer, botPageDays } from "@shared/bot-detector";
import { HandoffTaskBadge } from "@/components/HandoffTaskBadge";
import { TaskComposer } from "@/components/TaskComposer";
import { Button } from "@/components/ui/button";
import { useDecisionWriters } from "@/hooks/useDecisionWriters";
import { useFindingDecisions } from "@/hooks/useFindingDecisions";
import { useCanEditWorkspace } from "@/lib/browser-context";
import { botFixHandoff, isFixable, type FixableBot } from "@/lib/bot-fix-task";
import { formatInt, formatSeriesDate } from "@/lib/format";
import { findingEvidenceUrl, taskHandoffPrefill } from "@/lib/task-handoff";
import { cn } from "@/lib/utils";
import { AnswerText, Figures, MainAction, UNSURE_ID } from "./BotAnswer";
import { DayChart } from "./BotDayChart";
import { BotFixSheet } from "./BotFixSheet";
import { ShareStrip } from "./BotMarks";
import { BotSection, CrowdRow, GroupRow, RowHeadings, RowList, type Answering } from "./BotRows";
import { answerDays, answerRange, botHeadline, botsApart, countVisits, dayRange } from "./bot-figures";
import { botFixes, type BotFixed } from "./bot-fixes";
import { ReportSourceNext } from "./ReportSourceNext";
import { chartDay } from "./shared";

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

  const { from, to } = answerRange(answer) ?? window ?? { from: "", to: "" };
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
  // First the bot the answer names, so the button beside the sentence never
  // means another one, then the most visits.
  const named = (group: BotGroup): number => Number(group.id === answer.burst?.ref);
  const candidates = stillBots.filter(canFix).sort((a, b) =>
    named(b) - named(a) || b.fix.catches - a.fix.catches);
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
        action={<MainAction state={answer.state} candidates={candidates} bots={[...stillBots].sort((a, b) => named(b) - named(a))} fixes={fixes.open}
          unsure={[...unsure, ...unsureCrowds].filter((item) => item.verdict === "unclear").length} canAnswer={canEdit} onFix={(bot) => setFixing({ bot, form: false })} />}
      />

      {answer.parts && (answer.state === "bots" || answer.state === "none") ? <Figures parts={answer.parts} apart={botsApart(answer)} largest={largest} /> : null}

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
        <BotSection title="Not sure about these" id={UNSURE_ID}>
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
          <li>Notice last analyzed these visits on {formatSeriesDate(chartDay(analyzedAt, osTimeZone))}. It never blocks a visit and never changes a page.</li>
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
