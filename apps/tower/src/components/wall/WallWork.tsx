import { CircleCheck, Hand, LoaderCircle, Ban, ListTodo, ChartBar } from "lucide-react";
import type { OperatorPosture, WorkSummary } from "@shared/wall";
import { wallMetricTiles, type WallWidget, type WallMetricSource } from "@shared/wall-layout";
import type { CSSProperties, ReactNode } from "react";
import { WallMetricBinding, useWallMetricBinding } from "./WallMetricBinding";
import { sumWorkWeeks, weekMove, type WeekMove } from "@shared/work";
import { useCustomerServer } from "@/lib/browser-context";
import { operatorWaiting } from "@/lib/operator-posture";
import { tasksOutdated } from "@shared/task-age";
import { formatInt } from "@/lib/format";
import { MetricTile, NumberMetric, type MetricMovement } from "./MetricWidgets";
import { WorkStatus } from "./WorkStatus";
import "./WallWork.css";
import "./WallRowHeading.css";

export interface WallWorkProps {
  projects: readonly (WorkSummary | null)[];
  operator: OperatorPosture | null | undefined;
  nowMs: number;
  widget?: WallWidget;
}

function movement(move: WeekMove | null | undefined): MetricMovement | undefined {
  return move ? { label: formatInt(Math.abs(move.by)), basis: "vs a week ago", direction: move.direction, tone: move.verdict === "good" ? "positive" : move.verdict === "bad" ? "negative" : "neutral" } : undefined;
}

function WeeklyCompletions({ done, before, partial, complete }: { done: number | null; before: number | null; partial: boolean; complete: boolean }) {
  const binding = useWallMetricBinding();
  const config = binding?.configured ? binding.tile : undefined;
  const value = done === null || (partial && done === 0) ? null : formatInt(done);
  const qualifier = value !== null && partial ? "At least" : undefined;
  if (config?.display === "number") return <NumberMetric title="Done this week" icon={CircleCheck} value={value} qualifier={qualifier} />;
  const comparable = complete && config?.reference !== false && done !== null && before !== null;
  const max = Math.max(1, done ?? 0, before ?? 0);
  return <MetricTile icon={CircleCheck} title="Done this week" size="wide" className="wall-weekly-completions">
    <div className="wall-weekly-comparison">
      <div className="wall-weekly-count">
        {qualifier ? <span className="wall-metric-note wall-metric-qualifier">{qualifier}</span> : null}
        <strong className="wall-metric-value" data-metric-value>{value ?? <span aria-label="Unavailable">—</span>}</strong>
        {done === null ? <span className="wall-metric-note">History unavailable</span> : null}
      </div>
      {comparable ? <div className="wall-weekly-benchmark" data-week-comparison>
        <div className="wall-weekly-bars" role="img" aria-label={`${formatInt(done)} completed this week. ${formatInt(before)} by the same time last week.`}>
          <span data-week-bar="current" style={{ "--week-bar-fill": `${done / max * 100}%` } as CSSProperties} />
          <span data-week-bar="previous" style={{ "--week-bar-fill": `${before / max * 100}%` } as CSSProperties} />
        </div>
        <div className="wall-weekly-reference"><strong>{formatInt(before)}</strong> by this time last week</div>
      </div> : null}
    </div>
  </MetricTile>;
}

export function WallWork({ projects, operator, nowMs, widget }: WallWorkProps) {
  const customer = useCustomerServer();
  const observed = projects.filter((work): work is WorkSummary => work !== null);
  const partial = observed.length < projects.length;
  const weeks = sumWorkWeeks(observed.map(work => work.weeks));
  const waiting = operatorWaiting(operator, nowMs, customer);
  const waitingValue = waiting && (waiting.count > 0 || (!waiting.partial && !waiting.stale)) ? formatInt(waiting.count) : null;
  const allUrgent = waiting && !waiting.partial && !waiting.stale && waiting.count > 0 && waiting.urgent === waiting.count;
  const waitingNote = [
    allUrgent ? (waiting.count === 1 ? "Urgent" : "All urgent")
      : waiting?.urgent ? `${waiting.partial ? "at least " : ""}${waiting.urgent} urgent` : null,
    !waiting ? "not read" : waiting.partial ? "Some projects unread" : waiting.stale ? "Snapshot stale" : null,
  ].filter(Boolean).join(" · ");
  const history = (data: NonNullable<typeof weeks>["blocked"]["history"]) => data?.length ? { data, startLabel: "7 days ago", endLabel: "Today" } : undefined;
  const counts = observed.length ? observed.reduce((sum, work) => ({
    open: sum.open + work.open, inProgress: sum.inProgress + work.inProgress, blocked: sum.blocked + work.blocked,
  }), { open: 0, inProgress: 0, blocked: 0 }) : null;
  const inProgress = counts?.inProgress ?? null;
  const blocked = counts?.blocked ?? null;
  const availableCount = (value: number | null) => value === null || (partial && value === 0) ? null : formatInt(value);
  const qualifier = (value: number | null) => partial && value !== null && value > 0 ? "At least" : undefined;
  const stale = observed.some(work => tasksOutdated(work.capturedAt, nowMs, customer));
  const complete = !partial && !stale;
  const inProgressHistory = history(!partial && !stale && weeks?.inProgress.now === inProgress ? weeks?.inProgress.history : undefined);
  const blockedHistory = history(!partial && !stale && weeks?.blocked.now === blocked ? weeks?.blocked.history : undefined);
  if (!observed.length && waiting === null) return <section aria-label="Work this week" data-wall-work="none" data-material-condition="human-gates" className="flex items-center gap-3 text-wall-body text-muted-foreground"><ListTodo className="size-5 shrink-0" aria-hidden />Tasks unknown</section>;
  const metrics: Partial<Record<WallMetricSource, ReactNode>> = {
    "decisions": <div data-material-condition="human-gates" data-wall-decisions={waiting && waiting.count > 0 ? "waiting" : undefined}>
      <NumberMetric icon={Hand} title="Your decisions" context="All projects" value={waitingValue} qualifier={waitingValue !== null && waiting?.partial ? "At least" : undefined} note={waitingNote || undefined} />
    </div>,
    "task-status": <MetricTile icon={ChartBar} title="Task status"><WorkStatus counts={counts} partial={partial} /></MetricTile>,
    "in-progress": <NumberMetric icon={LoaderCircle} title="In progress" value={availableCount(inProgress)} qualifier={qualifier(inProgress)} movement={!partial && !stale ? movement(weekMove("inProgress", inProgress, weeks?.inProgress.before ?? null)) : undefined} history={inProgressHistory} note={!partial && !inProgressHistory ? "History unavailable" : undefined} />,
    "blocked": <NumberMetric icon={Ban} title="Blocked" value={availableCount(blocked)} qualifier={qualifier(blocked)} movement={!partial && !stale ? movement(weekMove("blocked", blocked, weeks?.blocked.before ?? null)) : undefined} history={blockedHistory} note={!partial && !blockedHistory ? "History unavailable" : undefined} />,
    "done": <WeeklyCompletions done={weeks?.done.now ?? null} before={weeks?.done.before ?? null} partial={partial} complete={complete} />,
  };
  const tiles = wallMetricTiles(widget ?? { id: "work", type: "work", width: 1 });
  const configured = widget?.settings?.metrics !== undefined;
  return <section aria-label="Work this week" data-wall-work className="wall-work">
    <header className="wall-row-heading wall-work-heading"><ListTodo className="size-5 text-muted-foreground" aria-hidden /><h2 className="wall-row-title">Work this week</h2>{stale ? <span className="wall-work-context">Snapshot stale</span> : null}</header>
    <div data-metrics-configured={configured || undefined} style={configured ? { "--wall-metric-tracks": tiles.map(tile => `minmax(0, ${tile.size === "narrow" ? .65 : tile.size === "wide" ? 1.8 : 1}fr)`).join(" ") } as CSSProperties : undefined} className="wall-work-band">
      {tiles.map(tile => <WallMetricBinding key={tile.id} tile={tile} configured={configured}>{configured ? <div data-wall-metric-cell>{metrics[tile.source]}</div> : metrics[tile.source]}</WallMetricBinding>)}
    </div>
  </section>;
}
