import { connectHref } from "@shared/connect-panel";
import { isUnusedSource, type SourceReading } from "@shared/connection-status";
import { goalMeasure, LEAST_BASELINE_DAYS, LEAST_COVERAGE } from "@shared/goal-plan";
import { formatCalendarDate } from "./format";
import { goalTopic, matchMeasure, type Measurements, type ShortMeasure } from "./goal-measures";
import { deniedSource } from "./product-start";
import type { FoundSource } from "./source-matches";

export interface BaselineGap { text: string; link: { label: string; to: string } | null }

const needs = `A baseline needs ${LEAST_BASELINE_DAYS} days of reports.`;

/** Why a goal has no baseline and the one step that would give it one. */
export function baselineGap({ goal, measurements, sources, readings, asset, editing, origin }: {
  goal: string; measurements: Measurements; sources: FoundSource[]; readings: SourceReading[]; asset: string; editing: boolean;
  /** Where the saved baseline came from. */
  origin?: string;
}): BaselineGap {
  const report = { label: "Set up the nightly report", to: `/assets/${encodeURIComponent(asset)}/settings#data-collection` };
  const topic = goalTopic(goal);
  const wanted = topic && !topic.opposed ? topic : null;
  function connection(source: string, label: string) {
    if (source === "nightly-report") return report;
    // A source that was disconnected has left the product's readings.
    const provider = readings.find(row => row.id === source)?.provider ?? (source === "ga4" || source === "gsc" ? "google" : null);
    return provider ? { label, to: connectHref(provider, asset) } : null;
  }

  function short(row: ShortMeasure): BaselineGap {
    const { noun, source, sourceLabel } = goalMeasure(row.measure)!;
    if (row.state === "stale") return {
      text: `${sourceLabel} last reported ${noun} on ${formatCalendarDate(row.through)}. Check its connection to set a baseline.`,
      link: connection(source, `Check ${sourceLabel}`),
    };
    return { link: null, text: `${sourceLabel} reported ${noun} on ${row.days} of the last ${LEAST_BASELINE_DAYS} days. ` +
      (row.readyOn ? `A baseline could be ready on ${formatCalendarDate(row.readyOn)}.`
        : `A baseline needs at least ${Math.ceil(LEAST_BASELINE_DAYS * LEAST_COVERAGE)}.`) };
  }

  const ready = matchMeasure(goal, measurements);
  if (ready) return { link: null, text: editing ? "Choose what shows progress to set one."
    : `${goalMeasure(ready.baseline.measure)!.label} can be measured now. Edit the goal to add a baseline.` };
  const own = wanted && measurements.short.find(row => wanted.measure(row.measure));
  if (own) return short(own);

  // The connection that would count what the goal names.
  const feed = !wanted ? null : wanted.measure("gsc/clicks") || wanted.measure("gsc/impressions") ? "gsc"
    : wanted.measure("ga4/active_users") ? "ga4" : "nightly-report";
  const unclear = sources.find(row => row.unclear && !row.answer && (!feed || feed === row.source));
  if (unclear) return { text: `Confirm that ${unclear.label} reads this product to use its history.`, link: null };
  const refused = sources.find(row => (row.source === feed || row.source === origin) && row.answer?.match === false);
  if (refused) return { text: `${refused.label} was marked as not this product. Connect the right one to set a new baseline.`,
    link: connection(refused.source, `Change ${refused.label}`) };
  if (wanted && feed === "nightly-report") return { link: report,
    text: `Nothing counts ${wanted.noun} yet. Send a daily count in the nightly report. ${needs}` };
  if (!wanted && measurements.usable.length) {
    return { text: "Choose the count that would show this, or save the goal without one.", link: null };
  }
  if (!wanted && measurements.short[0]) return short(measurements.short[0]);

  const denied = deniedSource(feed ? readings.filter(row => row.id === feed) : readings);
  if (denied) return { text: `${denied.label} can’t be read. Restore its access to set a baseline.`,
    link: { label: `Fix ${denied.label}`, to: connectHref(denied.provider!, asset) } };
  if (readings.some(row => (feed ? row.id === feed : row.provider) && !isUnusedSource(row.kind))) {
    return { text: `Waiting for the first reports. ${needs}`, link: null };
  }
  return {
    text: `Nothing ${wanted ? `counts ${wanted.noun}` : "measures this product"} yet. Connect ${feed === "gsc" ? "Google Search Console"
      : feed === "ga4" ? "Google Analytics" : "Google Analytics or Search Console"}. ${needs}`,
    link: { label: "Connect Google", to: connectHref("google", asset) },
  };
}
