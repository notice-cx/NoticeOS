import type { AssetDetailFor } from "@shared/asset-detail-views";
import { revenueCalendarDate } from "@shared/daily-revenue";
import { goalMeasure, LEAST_BASELINE_DAYS, LEAST_COVERAGE, periodDays, type GoalBaseline, type GoalPlan } from "@shared/goal-plan";
import { shiftLabel } from "@shared/surface";
import type { SeriesPoint, SignalTrend } from "@shared/wall";

/** Actions whose growth is safe to suggest. Growing a counter like "errors",
 * or guessing at the meaning of a custom event, would be a harmful default. */
export const actions = [
  { pattern: /^(?:sign_?ups?|registrations?)$/, value: "signups", purpose: "Create an account" },
  { pattern: /^(?:purchase|order)s?$/, value: "completed orders", purpose: "Buy a product" },
  { pattern: /^(?:(?:route|file|guide|app)_)?downloads?$/, value: "downloads", purpose: "Download a resource" },
  { pattern: /^(?:(?:source|recipe|item)_)?saves?$/, value: "saves", purpose: "Save something for later" },
  { pattern: /^(?:brief_)?exports?$/, value: "exports", purpose: "Export work" },
  { pattern: /^(?:subscriptions?|subscribes?)$/, value: "subscriptions", purpose: "Subscribe" },
  { pattern: /^bookings?$/, value: "bookings", purpose: "Make a booking" },
];

const isAction = (metric: string) => actions.some(action => action.pattern.test(metric));
/** Whole weeks, so a quiet weekend never makes one period look worse. */
const PERIODS = [28, 21, LEAST_BASELINE_DAYS];
const STALE_AFTER_DAYS = 7;
/** Search and analytics reports can take three days to settle. */
const SETTLING_DAYS = 3;

export interface Measurement {
  baseline: GoalBaseline;
  /** The best whole week inside the period, at the same rate. */
  best: number | null;
}
/** A source that measures something, without enough recent days to start from. */
export interface ShortMeasure {
  measure: string;
  state: "short" | "stale";
  /** Reported days: in the last two weeks when short. */
  days: number;
  through: string;
  /** When two full weeks will exist, if every coming day is reported. */
  readyOn: string | null;
}
export interface Measurements { usable: Measurement[]; short: ShortMeasure[] }

type Measured = Pick<AssetDetailFor<"sources">, "metrics" | "osTimeZone"> &
  Partial<Pick<AssetDetailFor<"sources">, "performance" | "executive">>;

function round(value: number) {
  if (value >= 10) return Math.round(value);
  const near = Math.round(value * 10) / 10;
  // A few actions a month are not zero.
  return near === 0 && value > 0 ? 0.1 : near;
}

function settled(trend: SignalTrend | undefined): SeriesPoint[] {
  if (!trend) return [];
  // These days hold an estimate, not a reading.
  const filled = new Set([...(trend.estimatedDates ?? []), ...(trend.gapDates ?? [])]);
  return [...(trend.contextSeries ?? []), ...trend.series].filter(point =>
    (!trend.provisionalFrom || point.t < trend.provisionalFrom) && !filled.has(point.t));
}

function measureSeries(data: Measured): [string, SeriesPoint[]][] {
  const people = data.executive?.product?.webDaily?.days ?? [];
  return [
    ...data.metrics.filter(metric => isAction(metric.name))
      .map((metric): [string, SeriesPoint[]] => ["nightly-report/" + metric.name, metric.series]),
    ["gsc/clicks", settled(data.performance?.webSearchClicks.google)],
    ["ga4/active_users", settled(data.performance?.activeUsers)],
    // A sampled count holds only some of the people, so it can't be compared.
    ["posthog/people", people.some(day => (day.sampledEvents ?? 0) > 0) ? [] : people.flatMap(day =>
      day.people === null ? [] : [{ t: day.date, v: day.people }])],
    ["bing-webmaster/clicks", settled(data.performance?.webSearchClicks.bing)],
    ["gsc/impressions", settled(data.performance?.webSearchImpressions.google)],
  ];
}

function average(points: SeriesPoint[], per: "day" | "week") {
  return points.reduce((sum, point) => sum + point.v, 0) / points.length * (per === "week" ? 7 : 1);
}

/** What this product's own sources can already measure, most specific first.
 * `after` leaves out the days a saved baseline already covers. */
export function goalMeasurements(data: Measured, nowMs: number, after = ""): Measurements {
  const today = revenueCalendarDate(new Date(nowMs), data.osTimeZone);
  const usable: Measurement[] = [], short: ShortMeasure[] = [];
  for (const [measure, series] of measureSeries(data)) {
    const per = goalMeasure(measure)?.per;
    if (!per) continue;
    const byDay = new Map(series.filter(point => Number.isFinite(point.v) && point.v >= 0 && point.t <= today && point.t > after)
      .map(point => [point.t, point]));
    const points = [...byDay.values()].sort((a, b) => a.t.localeCompare(b.t));
    const first = points[0]?.t, through = points.at(-1)?.t;
    if (!first || !through) continue;
    if (through < shiftLabel(today, -STALE_AFTER_DAYS)) {
      short.push({ measure, state: "stale", days: points.length, through, readyOn: null });
      continue;
    }
    const since = (days: number) => points.filter(point => point.t >= shiftLabel(through, 1 - days));
    // A source that started during the period did not miss its earlier days.
    const length = PERIODS.find(days => first <= shiftLabel(through, 1 - days) && since(days).length >= days * LEAST_COVERAGE);
    if (!length) {
      const span = periodDays(first, through);
      short.push({ measure, state: "short", days: since(LEAST_BASELINE_DAYS).length, through,
        readyOn: span < LEAST_BASELINE_DAYS ? shiftLabel(first, LEAST_BASELINE_DAYS) : null });
      continue;
    }
    const period = since(length);
    const weeks = Array.from({ length: length / 7 }, (_, week) => {
      const to = shiftLabel(through, -7 * week), from = shiftLabel(to, -6);
      return period.filter(point => point.t >= from && point.t <= to);
    }).filter(days => days.length >= 6).map(days => average(days, per));
    usable.push({
      baseline: { measure, value: round(average(period, per)), from: shiftLabel(through, 1 - length), to: through, days: period.length },
      best: weeks.length ? round(Math.max(...weeks)) : null,
    });
  }
  return { usable, short };
}

/** The best week the product already had, when that is a modest step. */
export function suggestTarget({ baseline: { value }, best }: Measurement) {
  if (best !== null && Math.round(best) > value && best <= value * 1.25) return { value: Math.round(best), from: "best" as const };
  return { value: Math.max(Math.ceil(value * 1.1), Math.floor(value) + 1), from: "step" as const };
}

/** Leaves as many new days as the baseline has, plus time for them to settle. */
export function suggestCheck(baseline: GoalBaseline, today: string) {
  return shiftLabel(today, periodDays(baseline.from, baseline.to) + SETTLING_DAYS);
}

export function dayInZone(nowMs: number, timeZone: string) {
  return revenueCalendarDate(new Date(nowMs), timeZone);
}

const action = (value: string) => actions.find(item => item.value === value)!.pattern;
const topics: { words: RegExp; noun: string; measure: (id: string) => boolean }[] = [
  ...([
    [/\bsign[ -]?ups?\b|\bregist(?:er|rations?)\b|\baccounts?\b/iu, "signups"],
    [/\borders?\b|\bpurchases?\b|\bbuy(?:ers?)?\b|\bsales?\b/iu, "completed orders"],
    [/\bdownloads?\b/iu, "downloads"], [/\bsaves?\b/iu, "saves"], [/\bexports?\b/iu, "exports"],
    [/\bsubscri(?:be|bers?|ptions?)\b/iu, "subscriptions"], [/\bbookings?\b/iu, "bookings"],
  ] as [RegExp, string][]).map(([words, noun]) => ({ words, noun,
    measure: (id: string) => id.startsWith("nightly-report/") && action(noun).test(id.slice(15)) })),
  { words: /\bimpressions?\b/iu, noun: "search impressions", measure: id => id === "gsc/impressions" },
  { words: /\bsearch(?:es)?\b|\bclicks?\b/iu, noun: "search clicks", measure: id => id.endsWith("/clicks") },
  { words: /\bvisit(?:s|ors?)?\b|\btraffic\b/iu, noun: "visitors", measure: id => id === "ga4/active_users" || id === "posthog/people" },
];
// "Reduce abandoned bookings" is not measured by more bookings.
const opposed = /\b(?:reduc\w*|fewer|less|lower\w*|decreas\w*|cut\w*|stop\w*|avoid\w*|prevent\w*|without|not|never|abandon\w*)\b|n[’']t\b/iu;

/** What the goal's own words ask to count. Null when they don't say. */
export function goalTopic(goal: string) {
  const topic = topics.find(item => item.words.test(goal));
  return topic ? { ...topic, opposed: opposed.test(goal) } : null;
}

export function matchMeasure(goal: string, { usable }: Measurements) {
  const topic = goalTopic(goal);
  return topic && !topic.opposed ? usable.find(item => topic.measure(item.baseline.measure)) ?? null : null;
}

/** The baseline is only as good as the source it came from. */
export function withoutBaseline(plan: GoalPlan): GoalPlan {
  return { ...plan, baseline: null, target: null, checkOn: null };
}

export interface PlanDraft { audience?: GoalPlan["audience"]; measure?: string; target?: string; checkOn?: string }

/** Fills what the person has not chosen: from the saved plan while the goal
 * stays the same, else from what is measured now. */
export function planGoal({ goal, draft, saved, suggested, measurements, today }: {
  goal: string;
  draft: PlanDraft;
  saved: { goal: string; plan?: GoalPlan } | null;
  suggested: GoalPlan["audience"];
  measurements: Measurements;
  today: string;
}): { plan: GoalPlan; hint: "best" | "step" | null; kept: boolean } {
  const audience = draft.audience ?? saved?.plan?.audience ?? suggested;
  const held = saved?.goal === goal ? saved.plan?.baseline ?? null : null;
  const measure = draft.measure ?? held?.measure ?? matchMeasure(goal, measurements)?.baseline.measure ?? "";
  const found = measurements.usable.find(item => item.baseline.measure === measure) ?? null;
  const kept = held?.measure === measure;
  const baseline = kept ? held : found?.baseline ?? null;
  if (!baseline) return { plan: { audience, baseline: null, target: null, checkOn: null }, hint: null, kept: false };
  const suggestion = !kept && found && !goalTopic(goal)?.opposed ? suggestTarget(found) : null;
  const typed = draft.target === undefined ? null : draft.target.trim() === "" ? { value: null } : { value: Number(draft.target) };
  return {
    plan: {
      audience, baseline,
      target: typed ? typed.value : kept ? saved!.plan!.target : suggestion?.value ?? null,
      checkOn: draft.checkOn !== undefined ? draft.checkOn || null
        : kept ? saved!.plan!.checkOn : suggestCheck(baseline, today),
    },
    hint: typed ? null : suggestion?.from ?? null, kept,
  };
}
