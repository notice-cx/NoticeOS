import { humanizeMetric } from "./alert-language";
import { integrationLabel } from "./integrations";
import { audiences } from "./product-goal";
import { shiftLabel } from "./surface";

export type Audience = typeof audiences[number];

/** The measured level a goal starts from, kept as it was when the goal was
 * saved. A later reading never rewrites it. */
export interface GoalBaseline {
  /** `<source>/<metric>`, such as `ga4/active_users`. */
  measure: string;
  /** The average over the reported days, at the measure's own rate. */
  value: number;
  /** First and last reported day, inclusive. */
  from: string;
  to: string;
  /** How many of those days had a reading. A missing day is not a zero. */
  days: number;
}

export interface GoalPlan {
  audience: Audience;
  /** Null when no usable measurement existed: never a zero in its place. */
  baseline: GoalBaseline | null;
  target: number | null;
  /** The day to compare the measure with its target. */
  checkOn: string | null;
}

/** The fewest days that hold two of each weekday, and the share of them that
 * must have a reading. */
export const LEAST_BASELINE_DAYS = 14;
export const LEAST_COVERAGE = 0.8;

const DAY_MS = 86_400_000;
const dayNumber = (day: string) => Date.parse(day) / DAY_MS;

/** Inclusive length of a period in days. */
export function periodDays(from: string, to: string) {
  return dayNumber(to) - dayNumber(from) + 1;
}

/** The first day a check could compare as many days as a baseline needs. */
export function earliestCheck({ to }: Pick<GoalBaseline, "to">) {
  return shiftLabel(to, LEAST_BASELINE_DAYS + 1);
}

const TRAFFIC: Record<string, { noun: string; per: "day" | "week" }> = {
  // One person can visit on two days, so daily visitors never add up.
  "ga4/active_users": { noun: "visitors", per: "day" },
  "posthog/people": { noun: "visitors", per: "day" },
  "gsc/clicks": { noun: "Google search clicks", per: "week" },
  "gsc/impressions": { noun: "Google search impressions", per: "week" },
  "bing-webmaster/clicks": { noun: "Bing search clicks", per: "week" },
};
const REPORTED = /^nightly-report\/([a-z][a-z0-9_]{0,63})$/;

export function goalMeasure(measure: string) {
  const metric = REPORTED.exec(measure)?.[1];
  const known = metric ? { noun: humanizeMetric(metric), per: "week" as const }
    : Object.hasOwn(TRAFFIC, measure) ? TRAFFIC[measure]! : null;
  if (!known) return null;
  const source = measure.split("/")[0]!;
  return { ...known, label: known.noun[0]!.toUpperCase() + known.noun.slice(1), source, sourceLabel: integrationLabel(source, source) };
}

function isDay(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const at = Date.parse(value);
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === value;
}
const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1e12;
const exactly = (input: unknown, keys: string[]): input is Record<string, unknown> =>
  !!input && typeof input === "object" && !Array.isArray(input) &&
  Object.keys(input).length === keys.length && keys.every(key => Object.hasOwn(input, key));

function isBaseline(input: unknown): input is GoalBaseline {
  if (!exactly(input, ["measure", "value", "from", "to", "days"])) return false;
  const { measure, value, from, to, days } = input;
  if (typeof measure !== "string" || !goalMeasure(measure) || !isCount(value) || !isDay(from) || !isDay(to) ||
      typeof days !== "number" || !Number.isSafeInteger(days)) return false;
  const length = periodDays(from, to);
  return length >= LEAST_BASELINE_DAYS && days <= length && days >= length * LEAST_COVERAGE;
}

/** A target or a check date without a baseline would have nothing to compare. */
export function isGoalPlan(input: unknown): input is GoalPlan {
  if (!exactly(input, ["audience", "baseline", "target", "checkOn"])) return false;
  const { audience, baseline, target, checkOn } = input;
  if (!audiences.some(name => name === audience)) return false;
  if (baseline === null) return target === null && checkOn === null;
  return isBaseline(baseline) && (target === null || isCount(target)) &&
    (checkOn === null || (isDay(checkOn) && checkOn >= earliestCheck(baseline)));
}
