import type { AssetDetailFor } from "@shared/asset-detail-views";
import type { AssetDetailPayload, FlagRecord } from "@shared/asset-detail";
import { reportAgedNow, translateAlert } from "@shared/alert-language";
// The alert row is the registry's `ListRow`, so this tab composes it rather
// than drawing a second one.
import { AlertRow } from "@/components/AlertRow";
import { ListPanel } from "@/components/surface/ListPanel";
import { eyebrowClass } from "@/components/surface/SectionLabel";
import { BarStrip } from "@/components/viz/BarStrip";
import { EventTimeline, type TimelineLane, type TimelineSpan } from "@/components/viz/EventTimeline";
import { NormalBand } from "@/components/viz/NormalBand";
import { Hero } from "@/routes/asset-detail/shared";
import { PageAnswer } from "@/components/surface/PageAnswer";
import { alertsLine } from "@/lib/alerts-line";
import { worstSeverity } from "@/lib/severity";
import { alertNormal, readingNights, shortHeadline } from "@/lib/alerts-board";
import { cn } from "@/lib/utils";

/** How far back the tab's timeline reaches: long enough to show what came
 * back after it was settled, short enough that a day is still a width. */
const WINDOW_DAYS = 30;
const DAY_MS = 86_400_000;

/**
 * Put current readings and their actions before the timeline. A recurring
 * problem still has one bar for each time it appeared in the last 30 days.
 */
export function AlertsTab({
  data,
  nowMs,
}: {
  data: AssetDetailFor<"alerts">;
  nowMs: number;
}) {
  const flags = { ...data.flags, open: data.flags.open.map((flag) => reportAgedNow(flag, nowMs)), snoozed: data.flags.snoozed.map((flag) => reportAgedNow(flag, nowMs)) };
  const open = [...flags.open].sort((a, b) => Number(b.severity === "error") - Number(a.severity === "error"));
  const assetId = data.asset.id;
  const timeline = siteAlertTimeline(flags, nowMs);
  return (
    <div className="flex flex-col gap-6">
      {/* One answer first, in /alerts' own words (`alertsLine`). With nothing
          open and nothing settled lately the answer is the whole of it: no
          empty panels saying "nothing" twice more. */}
      <PageAnswer
        answer={alertsLine(flags.open)}
        marks={{ "data-site-alerts-answer": worstSeverity(flags.open.map((flag) => flag.severity)) ?? "clear" }}
      />
      <Hero id="alerts">
        <div className="flex flex-col gap-6">
          {open.length > 0 && (
            <ListPanel title="Open" limit={5}>
              {open.map((flag) => (
                <AlertRow key={flag.id} flag={flag} nowMs={nowMs} assetId={assetId} evidence={alertNormal(flag) ? <Reading flag={flag} /> : undefined} />
              ))}
            </ListPanel>
          )}
          {timeline.spans.length > 0 ? (
            <section aria-label={`The last ${WINDOW_DAYS} days`} data-site-alert-timeline="" className="min-w-0">
              <h2 className={cn("m-0 pb-1", eyebrowClass)}>Last {WINDOW_DAYS} days</h2>
              <EventTimeline
                lanes={timeline.lanes}
                spans={timeline.spans}
                window={{ from: new Date(nowMs - WINDOW_DAYS * DAY_MS).toISOString(), to: new Date(nowMs).toISOString() }}
                nowMs={nowMs}
                timeZone={data.osTimeZone}
                ariaLabel={`Open and settled alerts on ${data.asset.displayName} over the last ${WINDOW_DAYS} days`}
                className="[--timeline-name:12rem]"
              />
            </section>
          ) : null}
        </div>
      </Hero>

      {/* Parked, under Open and never in History: a snooze is put off, not
          settled, and comes back on its date. The same panel `/alerts` draws,
          absent when nothing is parked. */}
      {flags.snoozed.length > 0 ? (
        <ListPanel
          title="Snoozed"
          limit={flags.snoozed.length}
        >
          {flags.snoozed.map((flag) => (
            <AlertRow key={flag.id} flag={flag} nowMs={nowMs} assetId={assetId} snoozed />
          ))}
        </ListPanel>
      ) : null}

      {flags.notCurrent.length > 0 ? (
        <ListPanel
          title="No longer current"
        >
          {flags.notCurrent.map((flag) => (
            <AlertRow key={flag.id} flag={flag} nowMs={nowMs} assetId={assetId} />
          ))}
        </ListPanel>
      ) : null}

      <div id="alert-history" className="scroll-mt-4">
        {flags.history.length > 0 ? (
          <ListPanel
            title="History"
            count={`${flags.history.length} settled`}
            // Collapsed to nothing: the timeline above draws the history and
            // the rows are one press away.
            limit={0}
          >
            {flags.history.map((flag) => (
              <AlertRow key={flag.id} flag={flag} nowMs={nowMs} assetId={assetId} history />
            ))}
          </ListPanel>
        ) : null}
      </div>
      {/* No About panel: the verification wears a glyph and its checks are
          rows in the Evidence panel, a repeating condition carries its "4× in
          4d" chip, and the verbs are the buttons in the opened row. */}
    </div>
  );
}

/**
 * The reading against its rule's normal, and the nights behind it when the
 * condition kept more than one: whether tonight is a dip or the latest of a
 * run. Nothing when the rule kept no normal.
 */
function Reading({ flag }: { flag: FlagRecord }) {
  const normal = alertNormal(flag);
  if (!normal) return null;
  const nights = readingNights(flag);
  const tone = flag.severity === "error" ? "text-error" : "text-warn";
  return (
    <div className={cn("grid gap-x-6 gap-y-2", nights ? "max-w-3xl sm:grid-cols-2" : "max-w-md")}>
      <NormalBand
        value={normal.value}
        low={normal.low}
        high={normal.high}
        label={normal.label}
        unit={normal.unit}
        bad={normal.bad}
        severity={flag.severity === "error" ? "error" : "warn"}
        format={normal.format}
      />
      {nights ? (
        <BarStrip
          data={nights}
          tone={tone}
          baseline={normal.level}
          format={normal.format}
          ariaLabel={`${normal.label}, each night it was read`}
          className="h-10 self-end"
        />
      ) : null}
    </div>
  );
}

/**
 * The window's rows and bars: one row per condition (a rule on a metric),
 * open conditions first and the worst of them leading, every open alert a bar
 * from its onset to now and every alert settled inside the window a closed
 * bar on the same row. A milestone is news, not a problem that ran from onset
 * to a fix, so it draws none.
 */
export function siteAlertTimeline(
  flags: AssetDetailPayload["flags"],
  nowMs: number,
): { lanes: TimelineLane[]; spans: TimelineSpan[] } {
  const start = nowMs - WINDOW_DAYS * DAY_MS;
  const condition = (flag: FlagRecord) => `${flag.ruleId}:${flag.metric ?? ""}`;
  const label = (flag: FlagRecord) => shortHeadline(translateAlert(flag).headline);
  const problem = (flag: FlagRecord) => flag.kind !== "milestone" && flag.severity !== "info";
  const lanes = new Map<string, TimelineLane & { rank: number }>();
  const spans: TimelineSpan[] = [];
  const lane = (flag: FlagRecord, rank: number) => {
    const key = condition(flag);
    const found = lanes.get(key);
    if (!found) lanes.set(key, { id: key, label: label(flag), rank });
    else found.rank = Math.min(found.rank, rank);
    return key;
  };
  for (const flag of flags.open) {
    if (!problem(flag)) continue;
    spans.push({
      id: `open:${flag.id}`,
      lane: lane(flag, flag.severity === "error" ? 0 : 1),
      from: flag.firstFiredAt,
      to: null,
      severity: flag.severity === "error" ? "error" : "warn",
      label: label(flag),
    });
  }
  for (const flag of flags.history) {
    const closed = flag.resolvedAt ?? flag.dispositionAt;
    if (!problem(flag) || closed === null || Date.parse(closed) < start) continue;
    spans.push({
      id: `settled:${flag.id}`,
      lane: lane(flag, 2),
      from: flag.firstFiredAt,
      to: closed,
      severity: flag.severity === "error" ? "error" : "warn",
      label: label(flag),
    });
  }
  const ordered = [...lanes.values()].sort((a, b) => a.rank - b.rank);
  return { lanes: ordered.map(({ rank: _rank, ...rest }) => rest), spans };
}
