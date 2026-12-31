import { parseLegacyCountWarning } from "@noticeos/contract/legacy-count-warning";
// Alert language — the one place a stored alert becomes a sentence an operator
// can act on. The store stays factual (`message` and `rule_inputs` are the
// rule's own evidence, never rewritten); translation happens here, at read
// time. An alert is `headline` (what happened, with magnitude, and on a series
// where up is bad it says improved/worsened), `hint` (what now) and `evidence`
// (the statistics, behind the popover glyph). Severity is never in the prose;
// the dot beside the line carries it.

import { BOT_BURST_RULE_ID, botAlertWords, readBotAlertFacts } from "@noticeos/contract/bot-alert";
import { CODEBASE_RULE_IDS } from "@noticeos/contract/codebase-measures";
import { WATCH_SERIES } from "@noticeos/contract/create-watch-window";
import { pagePath } from "@noticeos/contract/page-path";
import { ageMs, formatAge } from "./freshness";
import type { AnnotationItem, AnnotationKind } from "./annotations";
import { productNoun } from "./site-noun";
import { isTaskId } from "./tasks";

/** How far before an alert fired a change still counts as correlated: two
 * nights, wide enough to catch the deploy that shipped the evening before the
 * report that tripped the rule. */
export const CORRELATION_WINDOW_HOURS = 48;

/**
 * One line of "why this fired", shaped like the integrations register's
 * evidence so one EvidencePopover renders both. Alert evidence is always
 * `supporting`: it is the arithmetic behind a flag that already fired, so the
 * glyph stays the popover's neutral info mark.
 */
export interface AlertEvidence {
  polarity: "against" | "supporting";
  source: string;
  detail: string;
  at: string | null;
  /** A task id `detail` ends with, which the evidence panel links to its page. */
  task?: string;
}

/** The rendered alert: a sentence, an optional next step, and the numbers. */
export interface AlertLanguage {
  /** What happened, with magnitude. Never blank — falls back to the raw message. */
  headline: string;
  /** What now, when the rule has something specific to say. Absent is normal. */
  hint?: string;
  /** The statistics, for the popover. Empty when the rule keeps none. */
  evidence: AlertEvidence[];
  /** The site's own page about this, as the end of its address. */
  page?: { place: string; label: string };
}

/** One stored reading of an open condition: what the rule said at one run,
 * before a later run refreshed the flag (`flag_evidence`). The flag row is the
 * condition's current summary; these are the nights behind it. */
export interface FlagReading {
  /** When the reading was taken, ISO UTC. */
  at: string;
  message: string | null;
  /** `rule_inputs` as they stood at this reading, parsed; null if unreadable. */
  ruleInputs: Record<string, unknown> | null;
}

/** How many of an alert's readings its Evidence lists, and how many failed
 * fetches a site's Data sources tab lists: a week of nightly runs. */
export const READINGS_SHOWN = 7;

/** Everything the translator reads — every field is already on the flags row,
 * except `readings`, which a surface reads beside it. */
export interface AlertFacts {
  ruleId: string;
  /** `rule_inputs`, parsed server-side (the column is TEXT). null when absent
   * or unparseable, which degrades to the raw message rather than to a blank. */
  ruleInputs: Record<string, unknown> | null;
  metric: string | null;
  /** The rule's own stored words — the fallback for any rule not known here. */
  message: string | null;
  /** The other assets a cross-asset row stands for. Absent on an ordinary
   * alert and on a group of one. When present the headline states the fact
   * once, in the plural. */
  members?: readonly { assetDisplayName: string }[];
  /** The condition's stored readings, newest first — absent where the surface
   * did not read them, and empty on a store without the table. */
  readings?: readonly FlagReading[];
}

// --- small formatting helpers ----------------------------------------------

function num(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

function record(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

/** "plansSaved" → "plans saved", "ledgerRows" → "ledger rows". Envelope metric
 * names are the asset's own identifiers; an operator reads words. */
export function humanizeMetric(metric: string): string {
  return metric
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function sentenceCase(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** The metric as a sentence subject: "Plans saved". */
function metricName(metric: string | null): string {
  const words = metric ? humanizeMetric(metric) : "";
  return words ? sentenceCase(words) : "This metric";
}

function count(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

const SMALL_NUMBERS = [
  "Zero",
  "One",
  "Two",
  "Three",
  "Four",
  "Five",
  "Six",
  "Seven",
  "Eight",
  "Nine",
] as const;

/** A count at the start of a sentence: "Four assets have never reported".
 * Spelled to nine and digits after. Not a general number formatter; `count()`
 * is the one for magnitudes inside a sentence. */
export function spellCount(n: number): string {
  const rounded = Math.round(n);
  return rounded >= 0 && rounded < SMALL_NUMBERS.length
    ? SMALL_NUMBERS[rounded]!
    : count(rounded);
}

/** A baseline rounded to what an operator would say out loud: 39.28 → "39",
 * 6.5 → "7", 0.43 → "0.4" (never "0", which would read as "nothing normally"). */
function approx(n: number): string {
  return Math.abs(n) >= 1 ? String(Math.round(n)) : String(Number(n.toFixed(1)));
}

/** A per-day baseline: "~39/day". */
function rate(n: number): string {
  return `~${approx(n)}/day`;
}

/** A probability as a percentage an operator can weigh: 0.00196 → "0.2%". */
function percent(p: number): string {
  const pct = p * 100;
  if (pct >= 1) return `${Math.round(pct)}%`;
  if (pct >= 0.1) return `${pct.toFixed(1)}%`;
  return `${pct.toFixed(2)}%`;
}

/** A rule window in the unit it was configured in: 72 → "3 days", 36 → "36h". */
function windowLabel(hours: number): string {
  if (hours % 24 !== 0) return `${hours}h`;
  const days = hours / 24;
  return days === 1 ? "1 day" : `${days} days`;
}

/** The same window used as an adjective: "a 3-day window", "a 36h window". */
function windowAdjective(hours: number): string {
  return hours % 24 === 0 ? `${hours / 24}-day` : `${hours}h`;
}

/** What a zero on this metric most likely means: a zero usually means
 * something stopped, so the hint names the thing to go look at. */
const ZERO_HINT_BY_METRIC: Record<string, string> = {
  ledgerRows: "the bookkeeping import looks stalled",
};

function zeroHint(metric: string | null): string {
  return (metric ? ZERO_HINT_BY_METRIC[metric] : undefined) ?? "flow may be broken";
}

/** The last resort: the rule's own stored words, never a blank line. */
function rawFallback(facts: AlertFacts): string {
  const msg = facts.message?.trim();
  if (!msg) return facts.metric ? `${metricName(facts.metric)} alert` : "Alert fired";
  return facts.metric ? `${metricName(facts.metric)} — ${msg}` : msg;
}

// --- the rules --------------------------------------------------------------

/** Evidence is label and value, never a sentence: "Arrived · 22 in 24h",
 * "Chance if nothing changed · 0.2%". */
function flowEvidence(
  observedLabel: string,
  observed: number | null,
  baselinePerDay: number | null,
  pLowerTail: number | null,
  alpha: number | null,
  baseline?: { source: string; detail: string },
): AlertEvidence[] {
  const evidence: AlertEvidence[] = [];
  if (observed !== null) {
    evidence.push({
      polarity: "supporting",
      source: "Arrived",
      detail: `${count(observed)} ${observedLabel}`,
      at: null,
    });
  }
  if (baselinePerDay !== null) {
    evidence.push({
      polarity: "supporting",
      source: baseline?.source ?? "Normal · 7-day average",
      detail: baseline?.detail ?? `${baselinePerDay.toFixed(1)}/day`,
      at: null,
    });
  }
  if (pLowerTail !== null) {
    evidence.push({
      polarity: "supporting",
      source: "Chance if nothing changed",
      detail: alpha !== null
        ? `${percent(pLowerTail)} · fires below ${percent(alpha)}`
        : percent(pLowerTail),
      at: null,
    });
  }
  return evidence;
}

/** The same-weekday baseline as one evidence row: the rate, and the four dates
 * it was averaged over when the rule recorded them. */
function weekdayBaseline(
  baselinePerDay: number,
  dates: readonly string[],
  window?: string,
): { source: string; detail: string } {
  const over = window ? `4 prior ${window} windows` : dates.length > 0 ? dates.join(", ") : "4 prior weeks";
  return {
    source: "Normal · same weekday",
    detail: `${baselinePerDay.toFixed(1)}/day · ${over}`,
  };
}

function predictiveCountLanguage(facts: AlertFacts): AlertLanguage | null {
  const inputs = facts.ruleInputs ?? {};
  const prediction = inputs.prediction;
  const unavailable = { headline: rawFallback(facts), evidence: [] };
  if (!("prediction" in inputs)) return null;
  if (!prediction || typeof prediction !== "object" || Array.isArray(prediction)) return unavailable;
  const p = prediction as Record<string, unknown>;
  if (p.model !== "weekday-log-predictive-v1") return unavailable;
  const observed = num(inputs.windowObserved) ?? num(inputs.observed);
  const low = num(p.lower), high = num(p.upper);
  if (observed === null || observed < 0 || low === null || low < 0 || high === null || high < low) return unavailable;
  const hours = num(inputs.windowHours) ?? 24;
  if (hours <= 0) return unavailable;
  const window = windowLabel(hours);
  const counts = Array.isArray(p.comparisonCounts) ? p.comparisonCounts.filter((v): v is number => typeof v === "number" && Number.isFinite(v)) : [];
  const dates = Array.isArray(inputs.baselineComparisonDates) ? inputs.baselineComparisonDates.filter((v): v is string => typeof v === "string") : [];
  return {
    headline: `${metricName(str(inputs.metric) ?? facts.metric)} below expected range — ${count(observed)} in ${window}`,
    evidence: [
      { polarity: "supporting", source: "Observed", detail: `${count(observed)} in ${window}`, at: null },
      { polarity: "supporting", source: "Predicted range", detail: `${count(low)}–${count(high)} in ${window} · includes variability and trend uncertainty`, at: null },
      { polarity: "supporting", source: "Comparable periods", detail: counts.map((value, i) => `${dates[i] ?? `Period ${i + 1}`}: ${count(value)}`).join(" · "), at: null },
      { polarity: "supporting", source: "Comparison", detail: "Matching weekdays · recent trend · stored report counts", at: null },
    ],
  };
}

/** `flow-poisson-low` — the single-day drop at healthy volume. */
function poissonLow(facts: AlertFacts): AlertLanguage {
  const prediction = predictiveCountLanguage(facts);
  if (prediction) return prediction;
  const i = facts.ruleInputs ?? {};
  const metric = str(i.metric) ?? facts.metric;
  const observed = num(i.observed);
  const baseline = num(i.baselinePerDay);
  const comparisonDates = Array.isArray(i.baselineComparisonDates)
    ? i.baselineComparisonDates.filter((value): value is string => typeof value === "string")
    : [];
  const seasonal =
    str(i.baselineSource) === "same-weekday-4w" && baseline !== null
      ? weekdayBaseline(baseline, comparisonDates)
      : undefined;
  const evidence = flowEvidence(
    "in 24h",
    observed,
    baseline,
    num(i.pLowerTail),
    num(i.alpha),
    seasonal,
  );

  if (observed === null || baseline === null) return { headline: rawFallback(facts), evidence };
  if (observed === 0) {
    return {
      headline: `${metricName(metric)} hit zero — normally ${rate(baseline)}`,
      hint: zeroHint(metric),
      evidence,
    };
  }
  return {
    headline: `${metricName(metric)} well below normal — ${count(observed)} vs ${rate(baseline)}`,
    evidence,
  };
}

/** `flow-lowvol-window` — the multi-day window the rule widens to when daily
 * volume is too thin for a single day to mean anything. */
function lowVolumeWindow(facts: AlertFacts): AlertLanguage {
  const prediction = predictiveCountLanguage(facts);
  if (prediction) return prediction;
  const i = facts.ruleInputs ?? {};
  const metric = str(i.metric) ?? facts.metric;
  const observed = num(i.windowObserved);
  const baseline = num(i.baselinePerDay);
  const lambda = num(i.lambda);
  const hours = num(i.windowHours) ?? 72;
  const window = windowLabel(hours);
  const baselineHours = num(i.baselineWindowHours) ?? hours;
  const seasonal =
    str(i.baselineSource) === "same-weekday-4w" && baseline !== null
      ? weekdayBaseline(baseline, [], windowAdjective(baselineHours))
      : undefined;

  const evidence = flowEvidence(
    `in ${window}`,
    observed,
    baseline,
    num(i.pLowerTail),
    num(i.alpha),
    seasonal,
  );
  // The expected count across the window is the figure the chance is taken against.
  if (baseline !== null && lambda !== null) {
    evidence.push({
      polarity: "supporting",
      source: `Expected in ${windowAdjective(hours)} window`,
      detail: `~${approx(lambda)} · low volume, days pooled`,
      at: null,
    });
  }

  if (observed === null || baseline === null) return { headline: rawFallback(facts), evidence };
  if (observed === 0) {
    return {
      headline: `${metricName(metric)} hit zero — none in ${window}, normally ${rate(baseline)}`,
      hint: zeroHint(metric),
      evidence,
    };
  }
  return {
    headline: `${metricName(metric)} well below normal — ${count(observed)} in ${window}, normally ${rate(baseline)}`,
    evidence,
  };
}

/** `flow-pct-drop` — the percentage tripwire, gated on absolute volume. */
function percentDrop(facts: AlertFacts): AlertLanguage {
  const i = facts.ruleInputs ?? {};
  const metric = str(i.metric) ?? facts.metric;
  const observed = num(i.observed);
  const baseline = num(i.baselinePerDay);
  const dropFraction = num(i.dropFraction);
  const minDropFraction = num(i.minDropFraction);

  const evidence = flowEvidence("in 24h", observed, baseline, null, null);
  if (dropFraction !== null) {
    evidence.push({
      polarity: "supporting",
      source: "Drop",
      detail: minDropFraction !== null
        ? `${percent(dropFraction)} · fires at ${percent(minDropFraction)}+`
        : percent(dropFraction),
      at: null,
    });
  }

  if (observed === null || baseline === null || dropFraction === null) {
    return { headline: rawFallback(facts), evidence };
  }
  if (observed === 0) {
    return {
      headline: `${metricName(metric)} hit zero — normally ${rate(baseline)}`,
      hint: zeroHint(metric),
      evidence,
    };
  }
  return {
    headline: `${metricName(metric)} down ${percent(dropFraction)} — ${count(observed)} vs ${rate(baseline)}`,
    evidence,
  };
}

/** A late report's age in whole days, from two days on; null while it reads in hours. */
export function lateReportDays(hours: number): number | null {
  const whole = Math.round(hours);
  return whole < 48 ? null : Math.floor(whole / 24);
}

/** "No nightly report in 47h", and whole days from two days on. */
export function lateReportLine(hours: number): string {
  const days = lateReportDays(hours);
  return days === null ? `No nightly report in ${hours}h` : `No nightly report for ${days} days`;
}

/** `ingest-freshness` — the nightly report never arrived. Two failures share
 * this rule and must not share a sentence: an asset that reported and went
 * quiet has a lane that broke, while one that has never reported has a lane
 * that was never wired. */
function ingestFreshness(facts: AlertFacts): AlertLanguage {
  const i = facts.ruleInputs ?? {};
  const ageHours = num(i.ageHours);
  const ageNow = num(i.ageHoursNow) ?? ageHours;
  const thresholdHours = num(i.thresholdHours);
  const lastReceivedAt = str(i.lastReceivedAt);
  const registeredAt = str(i.registeredAt);
  const neverReported = str(i.state) === "never-reported";
  /** More than one asset behind this row: the sentence then has a plural
   * subject and the per-asset evidence stands down, because a registration
   * date belongs to one asset. */
  const group = facts.members && facts.members.length > 1 ? facts.members : null;
  /** Hours of this silence the OS's own connection was provably down. The
   * write side already subtracted them before deciding to fire; the field is
   * for the operator to read, not for the surface to re-litigate. */
  const osDarkHours = num(i.osDarkHours);

  const evidence: AlertEvidence[] = [];
  if (lastReceivedAt) {
    evidence.push({
      polarity: "supporting",
      source: "Last report accepted",
      detail: "",
      at: lastReceivedAt,
    });
  }
  if (osDarkHours !== null && osDarkHours > 0 && ageHours !== null) {
    // The one "against" row in the family: evidence that argues with the flag
    // it hangs on, placed before the threshold arithmetic.
    evidence.push({
      polarity: "against",
      source: "OS offline, not counted",
      detail: `${Math.round(osDarkHours)}h of ${Math.round(ageHours)}h · ${Math.round(ageHours - osDarkHours)}h unexplained`,
      at: null,
    });
  }
  if (group) {
    evidence.push({
      polarity: "supporting",
      source: "Products with no nightly reports",
      detail: group.map((member) => member.assetDisplayName).join(", "),
      at: null,
    });
  } else if (neverReported && registeredAt) {
    evidence.push({
      polarity: "supporting",
      source: "Registered, never reported",
      detail: "",
      at: registeredAt,
    });
  }
  if (thresholdHours !== null) {
    const limitDays = ageNow !== null && lateReportDays(ageNow) !== null && thresholdHours % 24 === 0 ? thresholdHours / 24 : null;
    evidence.push({
      polarity: "supporting",
      source: "Fires after",
      detail: `${limitDays === null ? `${thresholdHours}h` : `${limitDays} ${limitDays === 1 ? "day" : "days"}`} without a report`,
      at: null,
    });
  }

  if (neverReported) {
    // One sentence for one fact: the count belongs in the sentence, not in a
    // recurrence chip beside it.
    if (group) {
      return {
        headline: `${spellCount(group.length)} products have no nightly reports`,
        hint: "their nightly reporting may never have been wired up",
        evidence,
      };
    }
    return {
      headline: "No nightly report has EVER arrived",
      hint: "reporting may never have been wired up",
      evidence,
    };
  }
  if (ageNow === null) return { headline: rawFallback(facts), evidence };
  // The headline's age stays the raw age even when dark hours are credited;
  // the evidence carries the discount.
  return {
    headline: lateReportLine(Math.round(ageNow)),
    hint: "reporting may have stopped",
    evidence,
  };
}

/** What a failing pull most likely needs from the operator, read off the
 * status the provider returned. */
function pullFailureHint(status: number | null): string | undefined {
  if (status === null) return "the endpoint may be unreachable";
  if (status === 401 || status === 403) return "the fetch credentials may have expired";
  if (status === 404) return "the fetch URL may have moved";
  if (status === 429) return "the product is rate-limiting the fetch";
  if (status >= 500) return "the product's endpoint is erroring";
  return undefined;
}

/** A failed fetch's cause in a few words: the provider's own error name beats
 * our rendered string ("401 unauthorized"), else that string, else the status.
 * The one derivation for the alert's headline and a site's list of failed
 * fetches. */
export function pullFailureCause(inputs: Record<string, unknown> | null): string | null {
  const i = inputs ?? {};
  const status = num(i.status);
  const providerError = str(i.providerError);
  const error = str(i.error);
  return status !== null && providerError
    ? `${status} ${providerError}`
    : (providerError ?? error ?? (status !== null ? `HTTP ${status}` : null));
}

/** `asset-pull-failed` — the OS could not fetch the asset's report. The
 * inputs are rewritten on every failed night, so they carry how long it has
 * been going and what the latest cause was (the row's fired_at still dates the
 * first). Each night's own response is a stored reading, listed newest first. */
function pullFailed(facts: AlertFacts): AlertLanguage {
  const i = facts.ruleInputs ?? {};
  const status = num(i.status);
  const error = str(i.error);
  const url = str(i.url);
  const failureCount = num(i.failureCount) ?? 1;
  const lastFailedAt = str(i.lastFailedAt);

  // The provider's own error name beats our rendered string in a headline; the
  // full rendering (with the provider's sentence) stays in the evidence.
  const cause = pullFailureCause(facts.ruleInputs);

  const evidence: AlertEvidence[] = [];
  const readings = facts.readings ?? [];
  if (readings.length > 0) {
    // One row per failed night in the response's own words. The newest IS the
    // latest response, so that row is not repeated.
    for (const reading of readings.slice(0, READINGS_SHOWN)) {
      evidence.push({
        polarity: "supporting",
        source: "Failed fetch",
        detail: str(reading.ruleInputs?.error) ?? pullFailureCause(reading.ruleInputs) ?? reading.message ?? "",
        at: reading.at,
      });
    }
  } else if (error) {
    evidence.push({
      polarity: "supporting",
      source: "Latest response",
      detail: error,
      at: lastFailedAt,
    });
  }
  if (failureCount > 1) {
    evidence.push({
      polarity: "supporting",
      source: "Failed fetches",
      detail: `${failureCount} since the first`,
      at: null,
    });
  }
  if (url) {
    evidence.push({
      polarity: "supporting",
      source: "Endpoint",
      detail: url,
      at: null,
    });
  }

  if (!cause) return { headline: rawFallback(facts), evidence };
  const headline =
    failureCount > 1
      ? `Nightly report fetch failing ${failureCount} nights — latest: ${cause}`
      : `Nightly report fetch failed — ${cause}`;
  return { headline, hint: pullFailureHint(status), evidence };
}

function declaredProbability(p: number): string {
  const pct = p * 100;
  return pct > 0 && pct < 0.01 ? "less than 0.01%" : percent(p);
}

/** `asset-declared` — usually the asset's own human sentence; the one
 * exception is the Poisson signature above. */
function assetDeclared(facts: AlertFacts): AlertLanguage {
  const inputs = facts.ruleInputs ?? {};
  const msg = str(inputs.msg)?.trim() ?? facts.message?.trim();
  const match = parseLegacyCountWarning(msg);
  if (match?.windowHours === 24) {
    const { observed, baseline, probability } = match;
    const metric = str(inputs.metric) ?? facts.metric;
    if (
      Number.isFinite(observed) &&
      Number.isFinite(baseline) &&
      Number.isFinite(probability) &&
      observed >= 0 &&
      baseline >= 0 &&
      probability >= 0
    ) {
      return {
        headline: `${metricName(metric)} well below normal — ${count(observed)} vs ${rate(baseline)}`,
        evidence: [
          {
            polarity: "supporting",
            source: "Arrived",
            detail: `${count(observed)} in 24h`,
            at: null,
          },
          {
            polarity: "supporting",
            source: "Normal · product's 7-day average",
            detail: `${baseline.toFixed(1)}/day`,
            at: null,
          },
          {
            polarity: "supporting",
            source: "Product's own rule · poisson-24h",
            detail: `P≤${probability} (${declaredProbability(probability)})`,
            at: null,
          },
        ],
      };
    }
  }
  // Nothing to show but provenance: the asset raised this itself and attached
  // no statistics the OS recognises.
  return {
    headline: msg || rawFallback(facts),
    evidence: [
      {
        polarity: "supporting",
        source: "Raised by",
        detail: "the product's own nightly report · no statistics attached",
        at: null,
      },
    ],
  };
}

/** What went wrong, not which status came back: a sitemap can fail at 200 in
 * three ways (not XML, unreadable child sitemaps, a collapsed URL count), and
 * the check records which in `rule_inputs.reason`
 * (workers/ingest/src/hygiene.ts). The reason picks the sentence, and the
 * status is quoted only where it is itself the failure. */
function hygieneFailure(
  facts: AlertFacts,
  subject: "Home page" | "Sitemap",
): AlertLanguage {
  const inputs = facts.ruleInputs ?? {};
  const status = num(inputs.http_status);
  const error = str(inputs.error);
  const url = str(inputs.url);
  const occurrences = num(inputs.occurrences);
  const observedAt = str(inputs.lastObservedAt) ?? str(inputs.evaluatedAt);
  const reason = str(inputs.reason);
  const served = status !== null && status >= 200 && status < 300;
  // A served status is never a cause.
  const cause = status !== null && !served ? `HTTP ${Math.round(status)}` : error;

  const evidence: AlertEvidence[] = [];
  if (url) {
    evidence.push({
      polarity: "supporting",
      source: "URL checked",
      detail: url,
      at: observedAt,
    });
  }
  if (error) {
    evidence.push({
      polarity: "supporting",
      source: "Latest response",
      detail: error,
      at: observedAt,
    });
  }
  // The unreadable child sitemaps, as a value.
  const childrenFailed = reason === "child-unreachable" ? strings(inputs.children_failed) : [];
  if (childrenFailed.length > 0) {
    evidence.push({
      polarity: "supporting",
      source: "First unreadable",
      detail: childrenFailed.length > 1 ? `${childrenFailed[0]} · +${count(childrenFailed.length - 1)} more` : childrenFailed[0]!,
      at: observedAt,
    });
  }
  if (occurrences !== null && occurrences > 1) {
    evidence.push({
      polarity: "supporting",
      source: "Checks in a row",
      detail: count(occurrences),
      at: null,
    });
  }

  const hint =
    subject === "Sitemap" && reason === "unparseable"
      ? "the URL may be serving a page instead of XML"
      : subject === "Sitemap" && reason === "child-unreachable"
        ? "the index is there but its child sitemaps are not"
        : subject === "Sitemap" && status === 404
          ? "the sitemap may be missing or moved"
          : subject === "Home page" && (status === 401 || status === 403)
            ? "the product may be blocking the checker"
            : subject === "Home page" && status === 404
              ? "the configured home URL may be wrong"
              : undefined;

  if (subject === "Sitemap") {
    if (reason === "unparseable") {
      return {
        headline: served
          ? `Sitemap returned ${Math.round(status!)} but did not parse`
          : "Sitemap did not parse as XML",
        hint,
        evidence,
      };
    }
    if (reason === "child-unreachable") {
      const failed = Array.isArray(inputs.children_failed)
        ? inputs.children_failed.length
        : null;
      return {
        headline:
          failed !== null && failed > 0
            ? `Sitemap index has ${count(failed)} child sitemap${failed === 1 ? "" : "s"} the OS could not read`
            : "Sitemap index has child sitemaps the OS could not read",
        hint,
        evidence,
      };
    }
    if (reason === "count-collapse") {
      const urls = num(inputs.urls);
      const previous = num(inputs.previous_urls);
      return {
        headline:
          urls !== null && previous !== null
            ? `Sitemap shrank to ${count(urls)} URLs — was ${count(previous)}`
            : "Sitemap URL count collapsed",
        hint,
        evidence,
      };
    }
  }

  if (!cause) return { headline: rawFallback(facts), evidence };
  return { headline: `${subject} check failed — ${cause}`, hint, evidence };
}

/**
 * `os-egress-down` — the one alert whose subject is the OS itself. It fires on
 * asset #0's row when the nightly lanes could not reach the network at all,
 * and its job is to say that tonight's quiet is the OS's and not the
 * portfolio's.
 */
function egressDown(facts: AlertFacts): AlertLanguage {
  const i = facts.ruleInputs ?? {};
  const beacons = Array.isArray(i.beacons)
    ? i.beacons.map(record).filter((b): b is Record<string, unknown> => b !== null)
    : [];
  const unmeasured = Array.isArray(i.unmeasuredAssets)
    ? i.unmeasuredAssets.filter((value): value is string => typeof value === "string")
    : null;
  const failureCount = num(i.failureCount);
  const observedAt = str(i.lastFailedAt) ?? str(i.evaluatedAt);
  // Set once a reference site answers again while some collectors have not
  // yet re-run: the outage is over, and the alert is open only for the gaps
  // it left.
  const backAt = str(i.connectionBackAt);

  // The collectors still owing a re-run, named the way the Workflows page
  // names them, so the evidence row is a list to check rather than a sentence.
  const owed =
    i.lanes !== null && typeof i.lanes === "object" && !Array.isArray(i.lanes)
      ? Object.keys(i.lanes).map((lane) => OWED_COLLECTOR_LABELS[lane] ?? lane)
      : [];

  const evidence: AlertEvidence[] = [];
  if (backAt !== null) {
    evidence.push({
      polarity: "against",
      source: "Connection answered again",
      detail: owed.length > 0 ? `Waiting on ${owed.join(", ")}` : "Waiting on the next collection",
      at: backAt,
    });
  }
  if (beacons.length > 0) {
    evidence.push({
      polarity: "supporting",
      source: "Reference websites that could not be reached",
      // Verbatim: the argument for suppressing the asset alerts is that
      // unrelated sites failed the same way.
      detail: beacons
        .map((b) => `${str(b.url) ?? "beacon"}: ${str(b.error) ?? "no response"}`)
        .join("; "),
      at: observedAt,
    });
  }
  if (failureCount !== null && failureCount > 1) {
    evidence.push({
      polarity: "supporting",
      source: "Failed connectivity checks",
      detail: `${count(failureCount)} since the first`,
      at: null,
    });
  }
  if (unmeasured !== null && unmeasured.length > 0) {
    evidence.push({
      polarity: "supporting",
      source: "Not checked tonight",
      detail: unmeasured.join(", "),
      at: null,
    });
  }

  if (unmeasured === null) return { headline: rawFallback(facts), evidence };
  if (backAt !== null) {
    return {
      headline: `OS connection back — ${count(unmeasured.length)} ${productNoun(unmeasured.length)} not yet re-checked`,
      hint: "no action needed",
      evidence,
    };
  }
  return {
    headline: `OS is offline — ${count(unmeasured.length)} ${productNoun(unmeasured.length)} not checked`,
    hint: "check this machine's internet connection",
    evidence,
  };
}

/** Plain names for the collectors an outage can leave owing a re-run
 * (workers/ingest/src/egress.ts EGRESS_LANES). */
const OWED_COLLECTOR_LABELS: Record<string, string> = {
  pull: "nightly reports",
  hygiene: "search checks",
  "ga4-realtime": "Realtime traffic",
  "ga4-comparison": "Activity comparison",
  "ga4-journeys": "Journey reports",
  "google-signals": "Google",
  "bing-signals": "Bing",
  "signal-dumps": "traffic archives",
  dataforseo: "search rankings",
  posthog: "product analytics",
  uptime: "uptime checks",
  crux: "page speed",
};

/**
 * Which way is good on this series. `WATCH_SERIES` (packages/contract) is the
 * one polarity table; a metric it has never heard of falls back on its own
 * name, so an unrecognized `position`/`rank` never reads as higher-is-better.
 */
function improvesWhen(
  integration: string | null,
  metric: string | null,
): "up" | "down" {
  if (!metric) return "up";
  const exact = WATCH_SERIES.find(
    (series) =>
      series.metric === metric &&
      (integration === null || series.integration === integration),
  );
  if (exact) return exact.improvesWhen;
  const byMetric = WATCH_SERIES.filter((series) => series.metric === metric);
  const first = byMetric[0];
  if (first && byMetric.every((series) => series.improvesWhen === first.improvesWhen)) {
    return first.improvesWhen;
  }
  return /position|rank/i.test(metric) ? "down" : "up";
}

/**
 * The measured move, in words that carry their own valence: a series whose
 * good direction is down says improved/worsened, everything else keeps plain
 * up/down.
 */
function movementPhrase(delta: number, direction: "up" | "down"): string {
  const magnitude = `${Math.abs(delta).toLocaleString("en-US", { maximumFractionDigits: 2 })}%`;
  if (delta === 0) return "flat";
  if (direction === "down") {
    return `${delta > 0 ? "worsened" : "improved"} ${magnitude}`;
  }
  return `${delta > 0 ? "up" : "down"} ${magnitude}`;
}

/** A watch closes only after reading the outcome predicate registered before
 * the numbers existed. A confirmed decline is therefore a revert DECISION,
 * not a generic anomaly and not proof that an automatic rollback happened. */
function watchWindowClosed(facts: AlertFacts): AlertLanguage {
  const inputs = facts.ruleInputs ?? {};
  const outcome = str(inputs.outcome);
  const metric = str(inputs.metric) ?? facts.metric;
  const integration = str(inputs.integration);
  const reading = record(inputs.reading);
  const delta = num(reading?.delta_pct);
  const label = metricName(metric);
  const movement =
    delta === null ? null : movementPhrase(delta, improvesWhen(integration, metric));
  const measured = movement ? ` — ${label} ${movement}` : "";

  const evidence: AlertEvidence[] = [];
  const refKind = str(inputs.refKind);
  const ref = str(inputs.ref);
  if (ref) {
    evidence.push({
      polarity: "supporting",
      source: "Watched change",
      detail: `${refKind ? `${humanizeMetric(refKind)} ` : ""}${ref}`,
      at: str(inputs.registeredAt),
      // An annotation ref is the change's own id, never a task's.
      ...(refKind !== "annotation" && isTaskId(ref) ? { task: ref } : {}),
    });
  }
  if (metric || integration) {
    evidence.push({
      polarity: "supporting",
      source: "Outcome signal",
      detail: [integration, metric, movement].filter(Boolean).join(" · "),
      at: str(inputs.evaluatedAt),
    });
  }

  if (outcome === "kill_confirmed") {
    return {
      headline: `Revert decision needed${measured}`,
      hint: "decide whether to revert the watched change",
      evidence,
    };
  }
  if (outcome === "ship_confirmed") {
    return { headline: `Growth threshold met${measured}`, evidence };
  }
  if (outcome === "unmeasurable") {
    return { headline: `Outcome could not be measured${measured}`, evidence };
  }
  if (outcome === "inconclusive") {
    return { headline: `No clear result${measured}`, evidence };
  }
  return { headline: rawFallback(facts), evidence };
}

// --- the site checks that find a regression ---------------------------------
// Each stores a short headline with its values; the figures and the pages
// behind it are its `rule_inputs`, drawn here as label · value rows.

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

/** A sampled page's path: the site is the row's subject already. */
/** One row per named page: the page's path, and what tonight's reading found
 * on it (`marks`), or that it was not re-checked. */
function pageRows(inputs: Record<string, unknown>, urls: readonly string[], marks: "blocking" | "faults"): AlertEvidence[] {
  const pages = Array.isArray(inputs.pages)
    ? inputs.pages.map(record).filter((page): page is Record<string, unknown> => page !== null)
    : [];
  const byUrl = new Map(pages.map((page) => [str(page.url), page]));
  const at = str(inputs.lastObservedAt) ?? str(inputs.evaluatedAt);
  return urls.map((url) => {
    const page = byUrl.get(url);
    const found = page?.read === true ? strings(page[marks]) : [];
    return {
      polarity: "supporting",
      source: pagePath(url),
      detail: page?.read === true ? found.join(", ") : "not re-checked",
      at,
    };
  });
}

/** `hygiene-html-depth` — the home page's served HTML fell below half its norm. */
function htmlDepth(facts: AlertFacts): AlertLanguage {
  const i = facts.ruleInputs ?? {};
  const words = num(i.words);
  const median = num(i.baseline_median);
  const readings = num(i.baseline_readings);
  // Set while the count is compared with one the operator accepted.
  const acceptedOn = str(i.baseline_accepted_on);
  const ratio = num(i.threshold_ratio);
  const url = str(i.url);
  const at = str(i.lastObservedAt) ?? str(i.evaluatedAt);
  const evidence: AlertEvidence[] = [];
  if (words !== null) evidence.push({ polarity: "supporting", source: "Words served", detail: count(words), at });
  if (median !== null) {
    evidence.push(acceptedOn
      ? { polarity: "supporting", source: "Accepted as intended", detail: count(median), at: acceptedOn }
      : {
          polarity: "supporting",
          source: "Normal · median",
          detail: readings !== null ? `${count(median)} over ${count(readings)} readings` : count(median),
          at: null,
        });
  }
  if (ratio !== null) {
    evidence.push({ polarity: "supporting", source: "Fires at", detail: `${percent(ratio)} of the ${acceptedOn ? "accepted count" : "median"}`, at: null });
  }
  if (url) evidence.push({ polarity: "supporting", source: "URL checked", detail: url, at });
  if (words === null || median === null) return { headline: rawFallback(facts), evidence };
  return {
    headline: `Home page HTML fell to ${count(words)} words — was ${count(median)}`,
    hint: "the page may now render only in the browser",
    evidence,
  };
}

/** `hygiene-robots-ai` — robots.txt stopped being served, or newly disallows
 * AI crawlers it allowed. */
function robotsAccess(facts: AlertFacts): AlertLanguage {
  const i = facts.ruleInputs ?? {};
  const lost = strings(i.lost_bots);
  const previous = record(i.previous_bots);
  const allowedBefore = previous ? Object.values(previous).filter((allowed) => allowed === true).length : null;
  const status = num(i.http_status);
  const cause = status !== null ? `HTTP ${Math.round(status)}` : (str(i.error) ?? "no response");
  const at = str(i.lastObservedAt) ?? str(i.evaluatedAt);
  const previousOn = str(i.previous_observed_on);
  const url = str(i.url);

  const evidence: AlertEvidence[] = [];
  if (i.robots_vanished === true) evidence.push({ polarity: "supporting", source: "Latest response", detail: cause, at });
  if (lost.length > 0) evidence.push({ polarity: "supporting", source: "Newly disallowed", detail: lost.join(", "), at });
  if (allowedBefore !== null && previous) {
    evidence.push({
      polarity: "supporting",
      source: "Allowed before",
      detail: `${count(allowedBefore)} of ${count(Object.keys(previous).length)} AI crawlers`,
      at: previousOn,
    });
  }
  if (url) evidence.push({ polarity: "supporting", source: "URL checked", detail: url, at });

  if (i.robots_vanished === true) return { headline: `robots.txt no longer served — ${cause}`, evidence };
  if (lost.length === 0) return { headline: rawFallback(facts), evidence };
  const subject = lost.length <= 2 ? lost.join(" and ") : `${count(lost.length)} AI crawlers`;
  return { headline: `${subject} newly blocked by robots.txt`, evidence };
}

/** `hygiene-page-directives` — sampled pages newly carry a noindex, nofollow or
 * nosnippet that robots.txt cannot show. One row per page. */
function pageDirectives(facts: AlertFacts): AlertLanguage {
  const i = facts.ruleInputs ?? {};
  const blocked = strings(i.blocked_urls);
  const sampled = num(i.pages_sampled);
  const evidence = pageRows(i, blocked, "blocking");
  if (blocked.length === 0) return { headline: rawFallback(facts), evidence };
  return {
    headline:
      sampled !== null
        ? `Crawler directives closed ${count(blocked.length)} of ${count(sampled)} sampled pages`
        : `Crawler directives closed ${count(blocked.length)} sampled pages`,
    evidence,
  };
}

function formatDailyUsdEstimate(amount: number): string {
  return amount >= 10
    ? `$${Math.round(amount).toLocaleString("en-US")}/day`
    : `$${amount.toFixed(2)}/day`;
}

/** Why a missing or hidden page counts as a fault, by the check's `expected_by`. */
const PAGE_EXPECTED_BY: Record<string, string> = {
  sitemap: "The sitemap lists this page",
  "earlier-check": "An earlier check found this page without the fault",
};

/** The visits that proved people use a page no check had read. */
function visitsProof(i: Record<string, unknown>): string | null {
  const visits = num(i.expected_visits_28d);
  if (visits === null) return null;
  if (i.expected_by === "visits") return `It had ${count(visits)} visits in 28 days`;
  return i.expected_by === "search-visits" ? `It had ${count(visits)} visits from Google search in 28 days` : null;
}

/** `hygiene-page-structure` — one alert per failing top page (HTTP non-200,
 * `noindex`, missing `<title>` or canonical, or missing ad script), with an
 * estimated daily dollar figure at risk when revenue and session share exist. */
function pageStructure(facts: AlertFacts): AlertLanguage {
  const i = facts.ruleInputs ?? {};
  const failureLabels = strings(i.failure_labels);
  const failures = failureLabels.length > 0 ? failureLabels : strings(i.failures);
  if (failures.length > 0) {
    const url = str(i.url);
    const path = str(i.path) ?? (url ? pagePath(url) : str(facts.metric)) ?? "/";
    const atRisk = num(i.estimated_daily_usd_at_risk);
    const sessions = num(i.sessions_28d);
    const assetSessions = num(i.asset_sessions_28d);
    const meanDailyRevenue = num(i.mean_daily_revenue_usd);
    const at = str(i.lastObservedAt) ?? str(i.evaluatedAt);
    const evidence: AlertEvidence[] = [];
    if (url) evidence.push({ polarity: "supporting", source: "URL checked", detail: url, at });
    evidence.push({ polarity: "supporting", source: "Failures", detail: failures.join(", "), at });
    const expectedBy = PAGE_EXPECTED_BY[str(i.expected_by) ?? ""] ?? visitsProof(i);
    if (expectedBy) evidence.push({ polarity: "supporting", source: "Why it should work", detail: expectedBy, at });
    if (sessions !== null && assetSessions !== null && assetSessions > 0) {
      evidence.push({
        polarity: "supporting",
        source: "Traffic share (28d)",
        detail: `${count(sessions)} of ${count(assetSessions)} sessions (${percent(sessions / assetSessions)})`,
        at: null,
      });
    }
    if (meanDailyRevenue !== null && meanDailyRevenue > 0) {
      evidence.push({
        polarity: "supporting",
        source: "Daily revenue (28d avg)",
        detail: `${formatDailyUsdEstimate(meanDailyRevenue)}`,
        at: null,
      });
    }
    if (atRisk !== null && atRisk > 0) {
      evidence.push({
        polarity: "supporting",
        source: "Estimated at risk",
        detail: `~${formatDailyUsdEstimate(atRisk)} (estimate)`,
        at,
      });
    }
    const riskNote =
      atRisk !== null && atRisk > 0 ? ` · est. ${formatDailyUsdEstimate(atRisk)} at risk` : "";
    return {
      headline: `Page check failed on ${path} — ${failures.join(", ")}${riskNote}`,
      evidence,
    };
  }

  const faulty = strings(i.faulty_urls);
  const sampled = num(i.pages_sampled);
  const evidence = pageRows(i, faulty, "faults");
  if (faulty.length === 0) return { headline: rawFallback(facts), evidence };
  return {
    headline:
      sampled !== null
        ? `Page structure regressed on ${count(faulty.length)} of ${count(sampled)} sampled pages`
        : `Page structure regressed on ${count(faulty.length)} sampled pages`,
    evidence,
  };
}

/** The header names the security-headers check records, as people write them. */
const SECURITY_HEADER_LABELS: Record<string, string> = {
  "strict-transport-security": "Strict-Transport-Security",
  "content-security-policy": "Content-Security-Policy",
  "x-content-type-options": "X-Content-Type-Options",
  "x-frame-options": "X-Frame-Options",
  "referrer-policy": "Referrer-Policy",
  "permissions-policy": "Permissions-Policy",
};

/** `hygiene-security-headers` — the home page stopped sending a security
 * header it sent on the previous reading. One row per missing header, with the
 * value it was last served with. */
function securityHeaders(facts: AlertFacts): AlertLanguage {
  const i = facts.ruleInputs ?? {};
  const missing = strings(i.missing_headers);
  const previous = record(i.previous_headers);
  const at = str(i.lastObservedAt) ?? str(i.evaluatedAt);
  const previousOn = str(i.previous_observed_on);
  const present = num(i.present);
  const of = num(i.of);
  const url = str(i.url);
  const evidence: AlertEvidence[] = missing.map((name) => ({
    polarity: "supporting" as const,
    source: SECURITY_HEADER_LABELS[name] ?? name,
    detail: str(previous?.[name]) ? `was ${str(previous?.[name])}` : "missing",
    at: previousOn,
  }));
  if (present !== null && of !== null) {
    evidence.push({ polarity: "supporting", source: "Sent now", detail: `${count(present)} of ${count(of)} headers`, at });
  }
  if (url) evidence.push({ polarity: "supporting", source: "URL checked", detail: url, at });
  if (missing.length === 0) return { headline: rawFallback(facts), evidence };
  const subject = missing.length === 1
    ? (SECURITY_HEADER_LABELS[missing[0]!] ?? missing[0]!)
    : `${count(missing.length)} security headers`;
  return { headline: `Home page stopped sending ${subject}`, evidence };
}

/** `ga4-quota-pressure` — a property's GA4 token bucket is under a fifth full. */
function ga4Quota(facts: AlertFacts): AlertLanguage {
  const i = facts.ruleInputs ?? {};
  const buckets = Array.isArray(i.pressured)
    ? i.pressured.map(record).filter((bucket): bucket is Record<string, unknown> => bucket !== null)
    : [];
  const tightest = buckets.reduce<Record<string, unknown> | null>(
    (low, bucket) => (low === null || (num(bucket.remaining) ?? Infinity) / (num(bucket.threshold) ?? 1) < (num(low.remaining) ?? Infinity) / (num(low.threshold) ?? 1) ? bucket : low),
    null,
  );
  const remaining = num(tightest?.remaining);
  const reserve = num(tightest?.threshold);
  const period = str(tightest?.bucket)?.includes("PerHour") ? "hourly" : "daily";
  const lane = str(i.lane);
  const property = str(i.propertyRef);
  const at = str(i.lastObservedAt);

  const evidence: AlertEvidence[] = [];
  if (remaining !== null) {
    evidence.push({ polarity: "supporting", source: "Tokens left", detail: count(remaining), at });
  }
  if (reserve !== null) evidence.push({ polarity: "supporting", source: "Warns at", detail: `${count(reserve)} tokens`, at: null });
  if (str(i.pool)) evidence.push({ polarity: "supporting", source: "Quota", detail: str(i.pool) === "realtime" ? "Realtime" : str(i.pool) === "funnel" ? "Funnel" : "Core", at });
  if (lane) evidence.push({ polarity: "supporting", source: "Spent by", detail: OWED_COLLECTOR_LABELS[lane] ?? lane, at: null });
  if (property) evidence.push({ polarity: "supporting", source: "GA4 property", detail: property, at: null });

  if (remaining === null) return { headline: rawFallback(facts), evidence };
  return {
    headline: `GA4 ${period} quota low — ${count(remaining)} tokens left`,
    hint: "collections may fail until it refills",
    evidence,
  };
}

/** "Dec 19": the day a stored instant fell on, where the reader is. Its space
 * does not break, so a narrow screen never strands the number. */
function dayLabel(iso: string): string | null {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? null : at.toLocaleDateString("en-US", { month: "short", day: "numeric" }).replace(" ", "\u00a0");
}

/** `search-review-missing` — a search report was collected and the job that
 * files its review task never did. A report's date is a UTC day, so it is
 * written as stored and never moved to the reader's time zone. */
function searchReviewMissing(facts: AlertFacts): AlertLanguage {
  const i = facts.ruleInputs ?? {};
  const report = reportDay(str(i.reportDate));
  const reviewed = reportDay(str(i.newestReviewDate));
  const evidence: AlertEvidence[] = [];
  if (str(i.landedAt)) evidence.push({ polarity: "supporting", source: "Report collected", detail: "", at: str(i.landedAt) });
  evidence.push({ polarity: "supporting", source: "Newest review", detail: reviewed ? `for the ${reviewed} report` : "none", at: null });
  if (str(i.tasksReadAt)) evidence.push({ polarity: "supporting", source: "Tasks read", detail: "", at: str(i.tasksReadAt) });
  if (report === null) return { headline: rawFallback(facts), evidence };
  return {
    headline: `No review task for the ${report} search report`,
    hint: "run Search review tasks on Workflows",
    evidence,
  };
}

/** "Dec 14" for a stored UTC day. */
function reportDay(day: string | null): string | null {
  const at = new Date(`${day}T00:00:00Z`);
  return Number.isNaN(at.getTime()) ? null
    : at.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }).replace(" ", "\u00a0");
}

/** `backup-failed` stores its cause as the message's first sentence, ahead of
 * the last complete backup and what was still copied. */
function backupFailed(facts: AlertFacts): AlertLanguage {
  const i = facts.ruleInputs ?? {};
  const failedAt = str(i.failedAt);
  const missedAt = str(i.missedAt);
  const lastGoodAt = str(i.lastGoodAt);
  const copy = str(i.copy)?.trim().replace(/\.$/, "");
  const cause = /^(.+?)\. (?:Last|No) complete backup\b/.exec(facts.message?.trim() ?? "")?.[1]
    ?? (missedAt && !failedAt ? "Scheduled backup did not finish" : "Backup failed");
  const lastGood = lastGoodAt ? dayLabel(lastGoodAt) : null;
  const where = i.lastGoodOnlyLocal === true ? "only on this machine" : "";
  const evidence: AlertEvidence[] = [];
  if (failedAt) evidence.push({ polarity: "supporting", source: "Backup failed", detail: "", at: failedAt });
  else if (missedAt) evidence.push({ polarity: "supporting", source: "Backup was due", detail: "", at: missedAt });
  if (lastGoodAt) evidence.push({ polarity: "supporting", source: "Last complete backup", detail: where, at: lastGoodAt });
  if (copy) evidence.push({ polarity: "supporting", source: "Copies", detail: copy, at: null });
  return {
    headline: `${cause} — ${lastGood ? `last complete backup ${lastGood}${where && `, ${where}`}` : "no complete backup in the last 30 days"}`,
    evidence,
  };
}

/** `collection-permission-ending`: the yearly permission a workspace's
 * scheduled jobs run under, from a month before it ends. */
function collectionPermissionEnding(facts: AlertFacts): AlertLanguage {
  const i = facts.ruleInputs ?? {};
  const workspace = str(i.workspace), guide = str(i.guide), expiresAt = str(i.expiresAt);
  const ends = expiresAt ? new Date(expiresAt) : null;
  if (!workspace || !ends || Number.isNaN(ends.getTime())) return { headline: rawFallback(facts), evidence: [] };
  const evidence: AlertEvidence[] = [{ polarity: "supporting", source: "Permission ends", detail: "", at: expiresAt }];
  if (guide) evidence.push({ polarity: "supporting", source: "Renew on the server", detail: guide, at: null });
  return {
    headline: `Scheduled collection for ${workspace} stops on ${ends.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}`,
    hint: "renew its permission to keep it running",
    evidence,
  };
}

/** `bot-burst`: bots changed what the site's numbers say. The words come with
 * the rule, so the alert and the stored message cannot differ. */
function botBurst(facts: AlertFacts): AlertLanguage {
  const page = { place: "/bot-detector", label: "Bot Detector" };
  const stored = readBotAlertFacts(facts.ruleInputs);
  if (!stored) return { headline: rawFallback(facts), evidence: [], page };
  const { headline, hint, rows } = botAlertWords(stored);
  return { headline, hint, evidence: rows.map((row) => ({ polarity: "supporting", source: row.label, detail: row.text, at: null })), page };
}

/** A codebase rule stores one whole sentence. It is the headline, with the
 * figures it ends on in brackets moved behind the dash the other headlines use. */
function codebaseSentence(facts: AlertFacts): AlertLanguage {
  const said = facts.message?.trim().replace(/\.$/, "");
  if (!said) return { headline: rawFallback(facts), evidence: [] };
  const figures = /^(.+) \(([^()]+)\)$/.exec(said);
  return { headline: figures ? `${figures[1]} — ${figures[2]}` : said, evidence: [] };
}

const TRANSLATORS: Record<string, (facts: AlertFacts) => AlertLanguage> = {
  "flow-poisson-low": poissonLow,
  "flow-lowvol-window": lowVolumeWindow,
  "flow-pct-drop": percentDrop,
  "ingest-freshness": ingestFreshness,
  "asset-pull-failed": pullFailed,
  "asset-declared": assetDeclared,
  "hygiene-home-unreachable": (facts) => hygieneFailure(facts, "Home page"),
  "hygiene-sitemap": (facts) => hygieneFailure(facts, "Sitemap"),
  "hygiene-html-depth": htmlDepth,
  "hygiene-robots-ai": robotsAccess,
  "hygiene-page-directives": pageDirectives,
  "hygiene-page-structure": pageStructure,
  "hygiene-security-headers": securityHeaders,
  "search-review-missing": searchReviewMissing,
  "ga4-quota-pressure": ga4Quota,
  "ga4-realtime-quota-pressure": ga4Quota,
  "ga4-funnel-quota-pressure": ga4Quota,
  "os-egress-down": egressDown,
  "watch-window-closed": watchWindowClosed,
  "backup-failed": backupFailed,
  "collection-permission-ending": collectionPermissionEnding,
  [BOT_BURST_RULE_ID]: botBurst,
  ...Object.fromEntries(CODEBASE_RULE_IDS.map((id) => [id, codebaseSentence])),
};

/** A late report's stored age is the age at the run that last read it, so two
 * screens read hours apart would state two ages. This adds its age now, from
 * the arrival the rule stored. Anything else is returned as it came, a row
 * that stands for several assets included: it has no one arrival. */
export function reportAgedNow<T extends Pick<AlertFacts, "ruleId" | "ruleInputs" | "members">>(facts: T, nowMs: number): T {
  if (facts.ruleId !== "ingest-freshness" || facts.ruleInputs?.state !== "stale" || (facts.members?.length ?? 0) > 1) return facts;
  const received = Date.parse(str(facts.ruleInputs.lastReceivedAt) ?? "");
  if (!Number.isFinite(received) || received > nowMs) return facts;
  return { ...facts, ruleInputs: { ...facts.ruleInputs, ageHoursNow: Math.floor((nowMs - received) / 3_600_000) } };
}

/** Turn one stored alert into operator language. A rule this module has never
 * heard of falls back to the words the store already holds. */
export function translateAlert(facts: AlertFacts): AlertLanguage {
  const translate = TRANSLATORS[facts.ruleId];
  return translate ? translate(facts) : { headline: rawFallback(facts), evidence: [] };
}

// --- correlated changes -----------------------------------------------------

/** The changes on this asset's timeline that landed in the window before the
 * alert fired. Correlation, not causation. Sorted most-recent first. */
export function correlateChanges(
  changes: readonly AnnotationItem[],
  firedAt: string,
  windowHours: number = CORRELATION_WINDOW_HOURS,
): AnnotationItem[] {
  const fired = Date.parse(firedAt);
  if (Number.isNaN(fired)) return [];
  const from = fired - windowHours * 3_600_000;
  return changes
    .filter((c) => {
      const at = Date.parse(c.at);
      return !Number.isNaN(at) && at <= fired && at >= from;
    })
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

const KIND_NOUN: Record<AnnotationKind, { one: string; many: string }> = {
  deploy: { one: "deploy", many: "deploys" },
  "model-change": { one: "model change", many: "model changes" },
  config: { one: "config change", many: "config changes" },
  incident: { one: "incident", many: "incidents" },
  "autonomy-change": { one: "automation change", many: "automation changes" },
  external: { one: "external event", many: "external events" },
};

/** The chip's words. One change gets named and dated against the alert
 * ("deploy 14h before"); several get counted, and mixed kinds collapse to
 * "changes". null when nothing correlates. */
export function changesLabel(
  changes: readonly AnnotationItem[],
  firedAt: string,
  windowHours: number = CORRELATION_WINDOW_HOURS,
): string | null {
  if (changes.length === 0) return null;
  if (changes.length === 1) {
    const only = changes[0]!;
    const noun = KIND_NOUN[only.kind]?.one ?? "change";
    const gap = ageMs(Date.parse(firedAt), only.at);
    return gap === null ? `1 ${noun} before` : `${noun} ${formatAge(gap)} before`;
  }
  const kinds = new Set(changes.map((c) => c.kind));
  const noun =
    kinds.size === 1 ? (KIND_NOUN[changes[0]!.kind]?.many ?? "changes") : "changes";
  return `${changes.length} ${noun} in the ${windowLabel(windowHours)} before`;
}
