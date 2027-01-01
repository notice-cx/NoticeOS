import { CircleCheck, CircleHelp, Clock, RotateCcw } from "lucide-react";
import { useMemo, useRef, useState, type ReactNode } from "react";
import { applyBotCorrections, summarizeBotReport, type BotCrowd, type BotGroup, type BotVerdict } from "@noticeos/contract/bot-detector";
import { botCorrections, botDecisionKey } from "@noticeos/contract/bot-corrections";
import type { AssetDetailFor } from "@shared/asset-detail-views";
import { answerRange, botAnswer, botPageDays, botsApart, isAway, partsSince, type BotReading } from "@shared/bot-detector";
import { shiftLabel } from "@shared/surface";
import { HandoffTaskBadge } from "@/components/HandoffTaskBadge";
import { TaskComposer } from "@/components/TaskComposer";
import { Button } from "@/components/ui/button";
import { useCanEditWorkspace } from "@/lib/browser-context";
import { botFixHandoff, isFixable, mayGetRule, type FixableBot } from "@/lib/bot-fix-task";
import { formatInt, formatSeriesDate } from "@/lib/format";
import { findingEvidenceUrl, taskHandoffPrefill } from "@/lib/task-handoff";
import { cn } from "@/lib/utils";
import { AnswerText, Figures } from "./BotAnswer";
import { DayChart } from "./BotDayChart";
import { BotFixSheet } from "./BotFixSheet";
import { MainAction, UNSURE_ID } from "./BotMainAction";
import { PART, ShareStrip } from "./BotMarks";
import type { Answering } from "./BotReply";
import { BotSection, CrowdRow, GroupRow, RowHeadings, RowList } from "./BotRows";
import { CHECK_FAILED, answerDays, answerShares, botHeadline, countVisits, dayRange, knownByDay, oddIn, oddIsLarge, peopleOnlyPath, unclearIn } from "./bot-figures";
import { botFixes, type BotFixed } from "./bot-fixes";
import { useAssetTabPath } from "./AssetTabs";
import { useBotAnswers, useKeptFocus } from "./useBotAnswers";
import { ReportSourceNext } from "./ReportSourceNext";
import { chartDay } from "./shared";

const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0);

type Listed = BotCrowd | (BotGroup & { visitsInRange: number });
const visitsOf = (item: Listed): number => ("visitsInRange" in item ? item.visitsInRange : item.visits);
const nameOf = (item: Listed): string => ("title" in item ? item.title : item.name);
/** The id under which the person's answer about it is stored. */
const answerId = (item: Listed): string => ("answeredAs" in item && item.answeredAs) || item.id;
const bySize = (a: Listed, b: Listed): number => visitsOf(b) - visitsOf(a);
/** What the detection says about who stayed, for a group that is larger than all
 * known visitors together. */
const emptiness = ({ evidence }: Listed): string | undefined =>
  evidence.some((fact) => fact.sign === "larger-than-all-known") ? evidence.find((fact) => fact.sign === "nobody-read")?.text : undefined;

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
  if (reading.report.state === "failed") {
    return (
      <Opening eyebrow={`Google Analytics visits, analyzed on ${formatSeriesDate(chartDay(reading.analyzedAt, data.osTimeZone))}`} title={CHECK_FAILED}
        text={[reading.report.detail, ...reading.report.missing].join(" ")} />
    );
  }
  return <Reading key={data.asset.id} data={data} reading={reading} />;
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
        <h2 id="bot-answer" tabIndex={-1} className="m-0 mt-2 max-w-2xl text-balance text-display text-foreground outline-none max-sm:text-[2.1rem]">{title}</h2>
        <div className="mt-3 max-w-prose text-base leading-relaxed text-secondary-foreground wrap-anywhere">{text}</div>
        {action ? <div className="mt-5 flex flex-wrap items-center gap-x-4 gap-y-3">{action}</div> : null}
      </div>
      {aside}
    </section>
  );
}

function Reading({ data, reading: { id, report: saved, analyzedAt } }: { data: AssetDetailFor<"bot-detector">; reading: BotReading }) {
  const { asset, osTimeZone } = data;
  const canEdit = useCanEditWorkspace();
  const page = useRef<HTMLDivElement>(null);
  const keptFocus = useKeptFocus(page);
  const decisions = useBotAnswers(data, id, (refused) => setInView((before) => new Set(before).add(rows.get(refused) ?? refused)));
  const answered = JSON.stringify(botCorrections(decisions.current));
  const report = useMemo(() => applyBotCorrections(saved, JSON.parse(answered) as ReturnType<typeof botCorrections>), [saved, answered]);
  const answer = useMemo(() => botAnswer(report), [report]);
  const fixes = useMemo(() => botFixes(report, data.handoffTasks, data.annotations.items, osTimeZone),
    [report, data.handoffTasks, data.annotations.items, osTimeZone]);
  // The bot whose fix is on screen, and whether the task form took its place.
  const [fixing, setFixing] = useState<{ bot: FixableBot; form: boolean } | null>(null);
  // A task created here, until the page reads it back. From then on it is open or
  // closed as the task list says.
  const [filed, setFiled] = useState<Record<string, string>>({});
  const readBack = Object.keys(filed).filter((id) => data.handoffTasks?.some((task) => task.taskId === filed[id]));
  if (readBack.length > 0) setFiled((before) => Object.fromEntries(Object.entries(before).filter(([id]) => !readBack.includes(id))));
  // Where an answered row stood. It stays there until the page is opened again,
  // so Undo is where the person looks. Everything else follows the answer.
  const [placed, setPlaced] = useState<Record<string, BotVerdict>>({});
  // An answered busy time takes the name it was answered under, and gives it
  // back with the answer. Its row is the same one.
  const rows = useMemo(() => new Map(report.crowds.map((crowd, index) => [crowd.id, saved.crowds[index]?.id ?? crowd.id])), [report, saved]);
  const rowId = (item: Listed): string => rows.get(item.id) ?? item.id;
  const standing = (item: Listed): BotVerdict => placed[rowId(item)] ?? item.verdict;
  // What was answered before the page was opened is always in view, so the
  // person can find the answer and take it back. So is what they have to look at
  // again because the store refused the answer.
  const [inView, setInView] = useState(() => new Set([...report.groups, ...report.crowds]
    .filter((item) => item.corrected ?? item.outdatedCorrection ?? item.earlierAnswers).map((item) => rows.get(item.id) ?? item.id)));
  const always = (item: Listed): boolean => inView.has(rowId(item));
  const growth = peopleOnlyPath(useAssetTabPath()(asset.id, "growth"));

  const window = botPageDays(report);
  const answering = (item: Listed): Answering => {
    const key = botDecisionKey(answerId(item));
    const given = decisions.decisionOf(key);
    const before = (item.earlierAnswers ?? []).map((one) => ({ ...one, key: botDecisionKey(one.id) }));
    const savedOn = (about: string) => {
      const stored = data.decisions.find((decision) => decision.kind === "finding" && decision.key === about);
      return stored ? chartDay(stored.updatedAt, osTimeZone) : null;
    };
    return {
      given,
      on: savedOn(key),
      earlier: before.map(({ verdict, visits, key: about }) => ({ verdict, visits, on: savedOn(about) })),
      answer: canEdit ? (next) => {
        setPlaced((before) => ({ [rowId(item)]: item.verdict, ...before }));
        if (next === null && given === null) {
          for (const { key: about } of before) void decisions.decide(about, null);
          return;
        }
        // A new answer belongs to the visits as they are named now.
        void decisions.decide(next === null ? key : botDecisionKey(item.id), next).then((kept) => {
          // A row without the answer stands where its verdict belongs.
          if (!kept && next !== null) setPlaced(({ [rowId(item)]: _, ...others }) => others);
        });
      } : undefined,
    };
  };
  const site = useMemo(() => ({ id: asset.id, name: asset.displayName }), [asset.id, asset.displayName]);
  const evidenceUrl = useMemo(() => {
    const page = findingEvidenceUrl(asset.id);
    return page ? `${page}/bot-detector` : undefined;
  }, [asset.id]);

  const fixedOf = (group: BotGroup) => fixes.fixed.find((fix) => fix.group?.id === group.id);
  /** Whether a bot needs no fix any more: it stopped, or its fix is live. */
  const quiet = (group: BotGroup): boolean => {
    const done = fixedOf(group);
    return done ? done.result.state !== "still-here" : group.status.state === "gone";
  };
  const canFix = <T extends BotGroup>(group: T): group is T & FixableBot =>
    isFixable(group) && !filed[group.id] && !fixes.open.has(group.id) && !quiet(group);
  /** The task somebody works on for this bot. */
  const taskOf = (group: BotGroup): ReactNode => {
    const task = fixes.open.get(group.id);
    if (task) return <HandoffTaskBadge handoff={task} />;
    return filed[group.id] ? <span className="text-xs text-muted-foreground">Task {filed[group.id]} created</span> : null;
  };
  const fixAction = (group: BotGroup): ReactNode => taskOf(group) ?? (canFix(group) ? (
    <Button type="button" variant="outline" size="sm" aria-label={`Fix this: ${group.name}`} onClick={() => setFixing({ bot: group, form: false })}>Fix this</Button>
  ) : null);

  /** What is left to do about a fix after the person said that these are people. */
  const fixForPeople = (group: BotGroup): string | undefined => {
    const live = fixedOf(group);
    // Closing a task does not take back what was published.
    if (live) return `A fix for these visits went live on ${formatSeriesDate(live.on)}. To count these people again, take its rule out of the product.`;
    return taskOf(group) ? "The task that leaves these visits out of Google Analytics is still open. Close it as \"Won't do\", so that these people stay counted." : undefined;
  };

  const { from, to } = answerRange(answer) ?? window ?? { from: "", to: "" };
  const current = summarizeBotReport(report, from, to);
  const listed = window ? summarizeBotReport(report, window.from, window.to) : current;
  const inCurrent = new Set(current.groups.map((group) => group.id));
  const fixedIds = new Set(fixes.fixed.map((fix) => fix.group?.id));
  const stands = (items: readonly Listed[], verdict: BotVerdict) => items.filter((item) => standing(item) === verdict);
  const bots = stands([...current.groups, ...listed.crowds], "bot").sort(bySize);
  // An answer can move the first day of the numbers past the visits it is about.
  // Their row stays, with its Undo.
  const moved = stands(listed.groups, "unclear").filter((group) => !inCurrent.has(group.id) && rowId(group) in placed);
  const unsure = [...stands(current.groups, "unclear"), ...moved, ...stands(listed.crowds, "unclear")].sort(bySize);
  const people = stands([...listed.groups, ...listed.crowds], "people").sort(bySize);
  const earlier = stands(listed.groups, "bot").filter((group) => !inCurrent.has(group.id) && !fixedIds.has(group.id));
  // The bot the answer names comes first, so the action beside the sentence never
  // means another one. Without one, the largest that can be fixed does.
  const named = (group: BotGroup): boolean => knownByDay(group, answer) !== null;
  const stillBots = current.groups.filter((group) => group.verdict === "bot")
    .sort((a, b) => Number(named(b)) - Number(named(a)) || b.visitsInRange - a.visitsInRange);
  const needed = stillBots.filter((group) => !quiet(group) && !taskOf(group));
  // A bot that has not come for several days is no reason to start a fix now.
  const waiting = needed.filter((group) => !isAway(report, group));
  const fixable = waiting.find(canFix);
  const next = waiting.find(named) ?? fixable ?? waiting[0] ?? null;
  const worked = stillBots.find((bot) => taskOf(bot));
  const finished = stillBots.find(quiet);
  const away = next || worked ? undefined : needed.find((group) => isAway(report, group));
  const oddVisits = (item: Listed): number => ("title" in item ? unclearIn(item, from, to) : oddIn(item, from, to));
  const unanswered = unsure.filter((item) => item.verdict === "unclear").sort((a, b) => oddVisits(b) - oddVisits(a));
  const [odd] = unanswered;
  const small = report.groupsNotListed.groups;
  // The action already names the days that its fix waits for.
  const said = next && mayGetRule(next) ? next.provisionalDates : [];
  const counting = answer.gaps.counting.every((date) => said.includes(date)) ? [] : answer.gaps.counting;

  const row = (item: Listed, range = { from, to }) => ("visitsInRange" in item ? (
    <GroupRow key={item.id} group={item} from={range.from} to={range.to} reportDays={report.days.filter((day) =>
      day.date >= range.from && day.date <= range.to && (day.basis === "devices" || item.kind !== "device")).length}
      visits={item.visitsInRange} answering={answering(item)} action={fixAction(item)}
      note={item.verdict === "people" ? fixForPeople(item) : undefined} />
  ) : <CrowdRow key={rowId(item)} crowd={item} answering={answering(item)} />);
  const more = (what: string) => (hidden: readonly Listed[]) => (
    <><strong className="font-semibold text-foreground">{hidden.length} {what}</strong>, together {countVisits(sum(hidden.map(visitsOf)))}</>
  );

  return (
    <div ref={page} {...keptFocus} className="@container flex flex-col gap-10" data-bot-detector={answer.state}>
      <Opening
        eyebrow={answerDays(answer) ?? "Google Analytics visits"}
        title={botHeadline(answer)}
        text={<AnswerText answer={{ ...answer, gaps: { ...answer.gaps, counting } }} visits={listed.visits} />}
        aside={answer.state === "bots" ? <ShareStrip shares={answerShares(answer)} className="self-end" /> : undefined}
        action={<MainAction answer={answer} product={asset.displayName} next={next} working={worked ? { bot: worked, task: taskOf(worked) } : null}
          away={away ? { bot: away, since: partsSince(report, away) } : null}
          finished={finished ? { bot: finished, fix: fixedOf(finished) ?? null, since: partsSince(report, finished) } : null}
          busyTime={listed.crowds.filter((crowd) => crowd.verdict === "bot").sort(bySize)[0]?.title ?? null}
          bots={stillBots.length} smallerFix={next && fixable && next !== fixable ? fixable : null} canAnswer={canEdit} peopleOnly={growth}
          unsure={odd ? { groups: unanswered.length, largest: { name: nameOf(odd), visits: oddVisits(odd), fact: emptiness(odd) } } : null}
          onFix={(bot) => setFixing({ bot, form: false })} />}
      />

      {answer.parts && (answer.state === "bots" || answer.state === "none") ? <Figures parts={answer.parts} odd={oddIsLarge(answer)} apart={botsApart(answer)} oddApart={answer.large?.apart ?? 0} /> : null}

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
        <BotSection title={PART.bots.name}>
          <div>
            <RowHeadings />
            <RowList items={bots} first={3} always={always} row={(item) => row(item)} rest={more("smaller bots")} />
          </div>
        </BotSection>
      ) : null}

      {earlier.length > 0 && window ? (
        <BotSection title="Seen earlier" caption={`Not since ${formatSeriesDate(from)}`}>
          <RowList items={earlier} first={2} always={always} row={(item) => row(item, window)} rest={more("more")} />
        </BotSection>
      ) : null}

      {unsure.length > 0 ? (
        <BotSection title={PART.unclear.name} id={UNSURE_ID} caption={unsure.every((item) => item.verdict === "unclear") ? "None of these visits is counted as a bot" : undefined}>
          <RowList items={unsure} first={2} always={(item) => always(item) || moved.some((group) => group.id === item.id)} row={(item) => row(item, window && moved.some((group) => group.id === item.id) ? window : undefined)} rest={more("more")} />
        </BotSection>
      ) : null}

      {people.length > 0 ? (
        <BotSection title="Unusual, but people">
          <RowList items={people} first={2} always={always} row={(item) => row(item, window ?? undefined)} rest={more("more")} />
        </BotSection>
      ) : null}

      <BotSection title="How to read these numbers">
        <ul className="m-0 flex max-w-prose list-disc flex-col gap-1.5 ps-5 text-sm leading-relaxed text-secondary-foreground">
          {answer.left ? (
            <li>The numbers at the top start on {formatSeriesDate(shiftLabel(answer.left.lastSeen, 1))}. The bot "<bdi>{answer.left.name}</bdi>" was last seen the day before, and with its visits in they would describe the past.</li>
          ) : null}
          <li>The visits come from Google Analytics' report about devices. That report counts more visits than the daily total on Growth, so the two do not have to match.</li>
          {small > 0 ? <li>{formatInt(small)} more {small === 1 ? "group is" : "groups are"} not listed, with {countVisits(report.groupsNotListed.visits)}{small === 1 ? "" : " together"}. The numbers at the top include {small === 1 ? "it" : "them"}.</li> : null}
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
        <BotFixSheet group={fixing.bot} day={knownByDay(fixing.bot, answer)} site={site} evidenceUrl={evidenceUrl} onClose={() => setFixing(null)} onCreate={() => setFixing({ ...fixing, form: true })} />
      ) : null}
      {fixing?.form ? (
        <TaskComposer open onClose={() => setFixing(null)} prefill={taskHandoffPrefill(botFixHandoff(fixing.bot, site, evidenceUrl))}
          onFiled={(created) => setFiled((before) => ({ ...before, [fixing.bot.id]: created.id }))} />
      ) : null}
    </div>
  );
}

const RESULT = {
  gone: { Icon: CircleCheck, word: "Fixed", tone: "text-healthy" },
  "still-here": { Icon: RotateCcw, word: "Still coming", tone: "text-warn" },
  "too-early": { Icon: Clock, word: "Too early to tell", tone: "text-muted-foreground" },
  unknown: { Icon: CircleHelp, word: "Not known", tone: "text-muted-foreground" },
} as const;

function FixedRow({ fix, action }: { fix: BotFixed; action?: ReactNode }) {
  const { result, task, group } = fix;
  const { state } = result;
  const { Icon, word, tone } = RESULT[state];
  const text = group?.verdict === "people" ? `You said that these are real people. While the rule is in place, Google Analytics does not count them. ${result.text}` : result.text;
  const day = formatSeriesDate(fix.on);
  const side = (name: string, part: NonNullable<typeof result.before>) =>
    `${name}, ${dayRange(part.from, part.to)}: ${countVisits(part.visits)} in ${part.days} ${part.days === 1 ? "day" : "days"}`;
  const counting = result.provisionalDates;
  return (
    <li className="grid gap-x-6 gap-y-3 border-t border-border py-4 @3xl:grid-cols-[9rem_minmax(0,1.4fr)_minmax(0,1fr)_auto]" data-bot-fixed={state}>
      <span className="inline-flex h-6 w-fit items-center gap-1.5 text-sm font-semibold text-foreground">
        <Icon aria-hidden className={cn("size-4", tone)} />{result.partly ? `Partly fixed on ${day}` : state === "gone" ? `${word} on ${day}` : word}
      </span>
      <div className="min-w-0">
        <h3 className="m-0 text-sm font-semibold text-foreground wrap-anywhere">{group?.name ?? "A bot this report no longer lists"}</h3>
        <p className="m-0 mt-1 text-sm leading-relaxed text-secondary-foreground wrap-anywhere">{text}</p>
      </div>
      <div className="flex min-w-0 flex-col gap-0.5 text-xs leading-relaxed text-muted-foreground">
        <span>{fix.source === "release" ? `The change was published on ${day}.` : `The task was finished on ${day}.`}</span>
        {result.before ? <span>{side("Before", result.before)}</span> : null}
        {result.after ? <span>{side("After", result.after)}</span> : null}
        {counting.length > 0 ? <span>Google Analytics is still counting {dayRange(counting[0]!, counting.at(-1)!)}.</span> : null}
      </div>
      <div className="flex flex-wrap items-start gap-2">{action}<HandoffTaskBadge handoff={task} /></div>
    </li>
  );
}
