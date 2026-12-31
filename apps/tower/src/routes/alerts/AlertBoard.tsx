import { ChevronRight, Layers } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { intendedChange } from "@noticeos/contract/intended-change";
import { translateAlert } from "@shared/alert-language";
import { siteAddress } from "@shared/first-run";
import { ageMs } from "@shared/freshness";
import type { AttentionItem } from "@shared/wall";
import { ALERT_EVIDENCE_QUESTION, AlertPageLink, Recurrence, alertPopoverEvidence } from "@/components/AlertRow";
import { AlertVerification } from "@/components/AlertVerification";
import { ChangeChip } from "@/components/ChangeChip";
import { Drill } from "@/components/Drill";
import { EvidencePopover } from "@/components/EvidencePopover";
import { FlagActions } from "@/components/FlagActions";
import { HandoffTaskBadge } from "@/components/HandoffTaskBadge";
import { PropertyFavicon } from "@/components/PropertyFavicon";
import { FileTaskButton } from "@/components/TaskComposer";
import { Button } from "@/components/ui/button";
import { BarStrip } from "@/components/viz/BarStrip";
import { NormalBand } from "@/components/viz/NormalBand";
import { useSiteIcons } from "@/hooks/useSiteIcons";
import { useSitePath } from "@/hooks/useSitePath";
import { alertBoard, alertNormal, readingNights, shortHeadline, type BoardSite } from "@/lib/alerts-board";
import { alertTaskHandoff, isGrouped, memberNames } from "@/lib/attention";
import { formatInt } from "@/lib/format";
import { taskHandoffPrefill } from "@/lib/task-handoff";
import { cn } from "@/lib/utils";
import { AlertMark, BoardRow, DetectedAge, ROW_GRID } from "@/routes/alerts/BoardRow";

/**
 * The open alerts as one board: a section per site, worst site first, each
 * alert's reading drawn against the normal its rule computed; what has been
 * open for over a week folds under its own heading at the end, so an old
 * fault never sits as loud as a fresh one. Every matching row is here: a
 * triage page never keeps work out of sight behind a "Show more".
 */
export function AlertBoard({
  items,
  total,
  filtering,
  nowMs,
  focusId,
}: {
  items: readonly AttentionItem[];
  /** Every open alert, for "3 of 10 open" when a filter narrows the board. */
  total: number;
  filtering: boolean;
  nowMs: number;
  /** The row a timeline bar linked to. */
  focusId: number | null;
}) {
  const board = alertBoard(items, nowMs);
  const [showOld, setShowOld] = useState(false);
  const oldFocused = focusId !== null && board.longStanding.some((item) => item.id === focusId);
  // The old fold only under something fresher: a board of nothing but a
  // folded line would keep every open alert out of sight.
  const foldable = board.sites.length > 0;
  const unfolded = !foldable || showOld || oldFocused;
  // Each column is named once, beside the heading of the first site whose rows
  // fill it, so a name never stands over empty cells.
  const firstReading = board.sites.find((site) => site.items.some((item) => alertNormal(item) !== null));
  // Shown below every site, the old rows name a column only no site named.
  const oldHeads = {
    reading: unfolded && !firstReading && board.longStanding.some((item) => alertNormal(item) !== null),
    age: !foldable,
  };

  return (
    <section aria-label="Open alerts" data-alert-board="" className="@container flex flex-col">
      {/* No title: the tab above already says Open. The answer owns the
          total, so a count appears only when a filter has made the board
          show fewer. */}
      {filtering ? <p className="m-0 pt-1 text-xs tabular-nums text-muted-foreground">{formatInt(items.length)} of {formatInt(total)} open</p> : null}

      <ul className="m-0 list-none p-0">
        {board.sites.map((site, index) => (
          <SiteSection key={site.key} site={site} nowMs={nowMs} focusId={focusId} showCounts={total > 1 || filtering}
            heads={{ reading: site === firstReading, age: index === 0 }} />
        ))}
      </ul>

      {board.longStanding.length > 0 ? (
        <div className={cn(foldable && "border-t border-border/60")} data-alert-long-standing={board.longStanding.length}>
          <ColumnHeads {...oldHeads} className="">
            {foldable ? (
              <button
                type="button"
                aria-expanded={unfolded}
                onClick={() => setShowOld((value) => !value)}
                className="flex w-full items-center gap-2 pb-1 pt-3 text-start text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 motion-safe:transition-transform", unfolded && "rotate-90")} />
                <LongStandingTitle count={board.longStanding.length} />
              </button>
            ) : (
              <h3 className="m-0 pb-1 pt-3 text-xs font-medium text-muted-foreground">
                <LongStandingTitle count={board.longStanding.length} />
              </h3>
            )}
          </ColumnHeads>
          {unfolded ? (
            <ul className="-mx-3 list-none pb-2 pt-1">
              {board.longStanding.map((item) => (
                <AlertBoardRow key={item.id} item={item} nowMs={nowMs} focused={item.id === focusId} quiet showSite />
              ))}
            </ul>
          ) : (
            <div className="pb-3 ps-5">
              <p className="m-0 text-xs text-muted-foreground">
                {board.longStanding.map((item) => `${shortHeadline(translateAlert(item).headline)} on ${siteName(item)}`).join(" · ")}
              </p>
            </div>
          )}
        </div>
      ) : null}
    </section>
  );
}

function LongStandingTitle({ count }: { count: number }) {
  return (
    <span className="whitespace-nowrap">
      Open for over a week <span className="tabular-nums">· {formatInt(count)}</span>
    </span>
  );
}

function siteName(item: AttentionItem): string {
  return isGrouped(item) ? (memberNames(item) ?? item.assetDisplayName) : item.assetDisplayName;
}

/** A site's heading on the rows' own columns, naming the columns its rows are
 * the first to fill. The empty last cell is the rows' chevron. `className`
 * replaces the spacing, for a heading that carries its own. */
function ColumnHeads({ reading, age, className = "pt-4 pb-1", children }: { reading: boolean; age: boolean; className?: string; children: ReactNode }) {
  const head = "hidden self-end whitespace-nowrap pb-1 text-micro text-muted-foreground @2xl:row-start-1 @2xl:block";
  return (
    <div className={cn(ROW_GRID, className)}>
      <div className="col-span-4 row-start-1 min-w-0 @2xl:col-span-2">{children}</div>
      {reading ? <span aria-hidden className={cn(head, "@2xl:col-start-3")}>Reading against usual</span> : null}
      {age ? <span aria-hidden className={cn(head, "text-end @2xl:col-start-4")}>First detected</span> : null}
      <span aria-hidden className="hidden w-5 @2xl:col-start-5 @2xl:row-start-1 @2xl:block" />
    </div>
  );
}

function SiteSection({ site, nowMs, focusId, showCounts, heads }: {
  site: BoardSite; nowMs: number; focusId: number | null; showCounts: boolean; heads: { reading: boolean; age: boolean };
}) {
  const sitePath = useSitePath();
  const iconsOf = useSiteIcons();
  const errors = site.items.filter((item) => item.severity === "error").length;
  const warnings = site.items.length - errors;
  const counts = [errors > 0 ? `${formatInt(errors)} ${errors === 1 ? "error" : "errors"}` : null, warnings > 0 ? `${formatInt(warnings)} ${warnings === 1 ? "warning" : "warnings"}` : null]
    .filter(Boolean)
    .join(" · ");
  return (
    <li className="m-0 border-t border-border/60 first:border-t-0" data-alert-site={site.key}>
      <ColumnHeads {...heads}>
        <h3 className="m-0 flex min-w-0 flex-wrap items-center gap-2.5 text-base">
          {site.asset ? (
            <>
              <PropertyFavicon domain={site.asset} icons={iconsOf(site.asset)} displayName={site.name} className="size-8 rounded-control" />
              <Link to={sitePath(site.asset)} className="inline-flex min-w-0 items-center font-semibold wrap-anywhere text-foreground underline-offset-4 max-sm:min-h-11 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring" title={site.name}>
                {site.name}
              </Link>
            </>
          ) : (
            <>
              <Layers aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <span className="font-semibold text-foreground">{site.name}</span>
            </>
          )}
          {/* Read as "Plume Studio 2 warnings"; a flex gap is not a space. */}
          {showCounts && <>{" "}
            <span className={cn("rounded-tag px-2 py-1 text-xs font-medium tabular-nums", errors ? "bg-error-soft text-error" : "bg-warn-soft text-warn")}>{counts}</span>
          </>}
        </h3>
      </ColumnHeads>
      <ul className="-mx-3 list-none pb-2">
        {site.items.map((item) => (
          <AlertBoardRow key={item.id} item={item} nowMs={nowMs} focused={item.id === focusId} />
        ))}
      </ul>
    </li>
  );
}

function AlertBoardRow(props: { item: AttentionItem; nowMs: number; focused: boolean; quiet?: boolean; showSite?: boolean }) {
  return isGrouped(props.item) ? <GroupedAlertRow {...props} /> : <OpenAlertRow {...props} />;
}

/** The reading drawn against its rule's normal, or nothing when the rule kept none. */
function Reading({ item }: { item: AttentionItem }) {
  const normal = alertNormal(item);
  if (!normal) return null;
  return (
    <NormalBand
      value={normal.value}
      low={normal.low}
      high={normal.high}
      label={normal.label}
      unit={normal.unit}
      bad={normal.bad}
      severity={item.severity === "error" ? "error" : "warn"}
      format={normal.format}
      compact
    />
  );
}

/** The nights behind the condition, one bar each, against the rule's usual
 * level: whether tonight is a dip or the latest of a run. */
function Nights({ item }: { item: AttentionItem }) {
  const nights = readingNights(item);
  const normal = alertNormal(item);
  if (!nights || !normal) return null;
  return (
    <div className="w-full max-w-sm" data-alert-nights={nights.length}>
      <BarStrip
        data={nights}
        tone={item.severity === "error" ? "text-error" : "text-warn"}
        baseline={normal.level}
        format={normal.format}
        ariaLabel={`${normal.label}, each night it was read`}
        className="h-10"
      />
    </div>
  );
}

/** Which site, where a list holds several: the favicon its own page wears. */
function SiteTag({ id, name }: { id: string; name: string }) {
  const iconsOf = useSiteIcons();
  return (
    <>
      <span className="inline-flex items-center gap-1.5 text-muted-foreground">
        <PropertyFavicon domain={id} icons={iconsOf(id)} displayName={name} className="size-4" />
        {name}
      </span>
      <span aria-hidden className="text-muted-foreground">
        {" · "}
      </span>
    </>
  );
}

/**
 * One open alert. The age is the recorded first-seen time, not tonight's
 * re-reading; it does not prove the condition stayed true between checks.
 * Snooze and Resolve sit on the row; Mark read, Tune, a task and the site are
 * in the opened row, after the evidence.
 */
function OpenAlertRow({ item, nowMs, focused, quiet = false, showSite = false }: { item: AttentionItem; nowMs: number; focused: boolean; quiet?: boolean; showSite?: boolean }) {
  const alert = translateAlert(item);
  const openSite = useSitePath();
  return (
    <BoardRow
      marks={{ "data-alert-row": String(item.id), "data-flag-severity": item.severity, "data-flag-kind": item.kind }}
      focused={focused}
      quiet={quiet}
      mark={<AlertMark severity={item.severity} quiet={quiet} />}
      title={
        <>
          {showSite ? <SiteTag id={item.asset} name={item.assetDisplayName} /> : null}
          {alert.headline} <Recurrence item={item} nowMs={nowMs} />
        </>
      }
      caption={
        <>
          <AlertVerification verification={item.verification} firstDetectedAt={item.firstFiredAt} nowMs={nowMs} interactive={false} />
          {alert.hint ? ` · ${alert.hint}` : null}
        </>
      }
      evidence={<Reading item={item} />}
      age={ageMs(nowMs, item.firstFiredAt)}
      rowActions={<FlagActions flagId={item.id} assetId={item.asset} only={["snooze", "resolve"]} intended={intendedChange(item.ruleId, item.ruleInputs)} />}
      actions={
        <>
          <AlertPageLink page={alert.page} assetId={item.asset} />
          {item.handoffTasks?.map((handoff) => <HandoffTaskBadge key={handoff.taskId} handoff={handoff} />)}
          <FlagActions flagId={item.id} assetId={item.asset} ruleId={item.ruleId} metric={item.metric} only={["acknowledge", "tune"]} />
          {/* Mark read and Resolve say what was done with the ALERT; a task is
              what is being done about the CONDITION, so filing leaves the
              alert open until the condition clears. */}
          <FileTaskButton prefill={taskHandoffPrefill(alertTaskHandoff(item))} subject={alert.headline} variant="outline" />
          <Button asChild size="sm" variant="outline">
            <Link to={openSite(item.asset)}>Open {item.assetDisplayName}</Link>
          </Button>
        </>
      }
    >
      <Nights item={item} />
      <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <EvidencePopover
          evidence={alertPopoverEvidence(alert, item, nowMs)}
          question={ALERT_EVIDENCE_QUESTION}
          contextLabel={item.ruleId}
          nowMs={nowMs}
          triggerLabel="Evidence"
        />
        <ChangeChip changes={item.correlatedChanges} firedAt={item.firedAt} to={siteAddress(item.asset, "#timeline")} interactive />
        {/* Most alerts are anomalies; only the other kinds name themselves. */}
        {item.kind !== "anomaly" ? <span className="capitalize">{item.kind}</span> : null}
      </span>
    </BoardRow>
  );
}

/**
 * One row for one fact true of several sites, still actionable per site:
 * the members are inside, each with its own link, age and verbs. No
 * recurrence chip (`occurrences` here counts sites) and no File task (there
 * is no single firing to name). The age is the oldest member's.
 */
function GroupedAlertRow({ item, nowMs, focused, quiet = false }: { item: AttentionItem; nowMs: number; focused: boolean; quiet?: boolean }) {
  const alert = translateAlert(item);
  const openSite = useSitePath();
  const members = item.members ?? [];
  return (
    <BoardRow
      marks={{ "data-alert-row": String(item.id), "data-flag-severity": item.severity, "data-flag-kind": item.kind }}
      focused={focused}
      quiet={quiet}
      mark={<AlertMark severity={item.severity} quiet={quiet} />}
      // No site tag: the row has no single site, and naming the
      // representative would pin the portfolio's fact on one of its members.
      title={<span title={memberNames(item)}>{alert.headline}</span>}
      caption={
        <>
          <AlertVerification verification={item.verification} firstDetectedAt={item.firstFiredAt} nowMs={nowMs} interactive={false} />
          {` · ${alert.hint ?? memberNames(item) ?? "Grouped products"}`}
        </>
      }
      evidence={<Reading item={item} />}
      age={ageMs(nowMs, item.firstFiredAt)}
    >
      <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <EvidencePopover
          evidence={alertPopoverEvidence(alert, item, nowMs)}
          question={ALERT_EVIDENCE_QUESTION}
          contextLabel={item.ruleId}
          nowMs={nowMs}
          triggerLabel="Evidence"
        />
      </span>
      <span className="flex flex-col gap-1.5">
        {members.map((member): ReactNode => (
          <span key={member.id} className="flex flex-wrap items-center gap-x-2 gap-y-1" data-attention-group-member={member.asset}>
            <Drill interactive to={openSite(member.asset)} className="font-medium">
              {member.assetDisplayName}
            </Drill>
            <span className="tabular-nums text-muted-foreground">First detected <DetectedAge ms={ageMs(nowMs, member.firedAt)} /></span>
            <AlertVerification verification={member.verification} firstDetectedAt={member.firedAt} nowMs={nowMs} />
            <FlagActions flagId={member.id} assetId={member.asset} />
          </span>
        ))}
      </span>
    </BoardRow>
  );
}
