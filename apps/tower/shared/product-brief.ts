// A product brief: what Notice can conclude about one product from stored
// facts, and which source each conclusion rests on. Everything here is pure.
// No model writes a conclusion: each statement is a fixed sentence over a
// stored fact, and a section no fact supports says it is not known yet.
//
// A statement carries no figure. Figures sit in a source's `detail`, so a new
// day of readings does not count as a change of conclusion.

import type { ExecutiveInsight, ExecutiveSnapshot, ProductFunnel } from "./asset-detail";
import type { WatchScopeInput } from "@noticeos/contract/create-watch-window";

export const BRIEF_SECTIONS = ["customers", "business", "journeys", "tests", "constraints"] as const;
export type BriefSection = (typeof BRIEF_SECTIONS)[number];

/** The sections a founder can state. Active tests are recorded by the outcome
 * checks themselves, so nobody states one here. */
export const STATED_SECTIONS = ["customers", "business", "journeys", "constraints"] as const;
export type StatedSection = (typeof STATED_SECTIONS)[number];

export const MAX_STATEMENT = 400;

/** The ways a product can earn that a stored revenue source can confirm or
 * dispute, by `noticeos` revenue family. `none` is a product that earns nothing. */
export const BUSINESS_MODELS = {
  ads: { label: "Ads", earning: "ad revenue" },
  affiliate: { label: "Affiliate", earning: "affiliate revenue" },
  subs: { label: "Subscriptions and sales", earning: "subscription and sales revenue" },
  licensing: { label: "Licensing", earning: "licensing revenue" },
  none: { label: "No revenue yet", earning: "" },
} as const;
export type BusinessModel = keyof typeof BUSINESS_MODELS;

/** A founder's instruction, an observation of a stored fact, or an inference
 * Notice draws from one. */
export type BeliefKind = "instruction" | "observation" | "inference";

export interface BeliefSource {
  /** `<provider>/<report>`, in the vocabulary a finding names its reports in. */
  id: string;
  label: string;
  /** First day the evidence covers, when it covers a period. */
  from?: string;
  /** Last day it covers, or the instant it was recorded. Null when unknown. */
  at: string | null;
  /** What it was measured over: a page, a journey, the whole product. */
  scope: string;
  detail: string;
}

/** Why a conclusion needs another look. */
export type RecheckReason =
  | { code: "release"; label: string; at: string }
  | { code: "refused"; label: string; at: string | null }
  | { code: "off"; label: string }
  | { code: "missing"; label: string }
  | { code: "old"; label: string; at: string };

export interface Belief {
  key: string;
  section: BriefSection;
  kind: BeliefKind;
  statement: string;
  sources: BeliefSource[];
  /** When this statement was first concluded. */
  since: string;
  /** Reasons to look again; empty while the evidence still covers the product as it is. */
  recheck: RecheckReason[];
  /** Keys of conclusions in this brief that say otherwise. */
  contradictedBy: string[];
  /** No stored fact supports it any more. It stays until a person removes it. */
  carried?: true;
  /** The statement this one replaced, with the evidence it rested on then. */
  replaced?: Pick<Belief, "kind" | "statement" | "sources" | "since">;
  /** The account that stated it; the reader answers a name. */
  by?: string;
  /** The last day a measured surface has to stay as it is. */
  until?: string;
  /** The one page or search the conclusion is about. */
  scope?: WatchScopeInput;
  /** The business models a founder chose. */
  models?: BusinessModel[];
}

export interface UnknownSection { section: BriefSection; answer: string }

export interface Brief {
  /** The instant the stored facts were read. */
  asOf: string;
  beliefs: Belief[];
  /** Pairs of conclusions that disagree. Both stay in the brief. */
  conflicts: [string, string][];
  unknown: UnknownSection[];
}

export type BriefChangeKind = "new" | "replaced" | "recheck" | "contradicted" | "settled" | "ended";
export interface BriefChange { key: string; section: BriefSection; change: BriefChangeKind; statement: string; was?: string }

/** A founder's own words for one section. */
export interface FounderStatement { section: StatedSection; text: string; models?: BusinessModel[]; at: string; by: string }

export type BriefCause = "person" | "schedule";
/** One saved version. It is written once and never changed. */
export interface SavedBrief { version: number; savedAt: string; cause: BriefCause; by: string; changes: BriefChange[]; brief: Brief }
export type BriefVersion = Omit<SavedBrief, "brief">;

export interface ProductBriefView {
  /** 0 while nothing was saved. */
  version: number;
  saved: BriefVersion | null;
  /** The brief as the stored facts read now. Reading it saves nothing. */
  current: Brief;
  /** How `current` differs from the saved version; empty when it does not. */
  changes: BriefChange[];
  /** Newest first. `earliest` is the oldest version listed. */
  versions: BriefVersion[];
}

export type BriefWrite = { createdAt: string; expect: number } & (
  | { save: true }
  | { statement: { section: StatedSection; text: string; models?: BusinessModel[] } }
  | { withdraw: StatedSection }
  | { remove: string });

// --- the stored facts ------------------------------------------------------

export interface BriefRelease { at: string; label: string }
export interface BriefFunnel {
  id: string; label: string; source: { id: string; label: string }; from: string; at: string;
  unit: string; steps: { label: string; count: number | null }[];
}
export interface BriefRevenue {
  provider: string; source: string; name: string; family: string; currency: string; from: string; reportedThrough: string;
  /** Null when no day in the period was reported. */
  amountMinor: number | null; minorDigits: number;
}
export interface BriefFacts {
  now: string;
  /** Newest or oldest first; the rules order them. */
  releases: BriefRelease[];
  /** Providers whose newest attempt was refused, with the last read that worked. */
  refused: { provider: string; label: string; lastReadAt: string | null }[];
  /** Providers the product's settings turn off. */
  off: string[];
  channels: ExecutiveSnapshot["channels"];
  productFunnels: ProductFunnel[];
  journeys: { id: string; label: string; goal: string; steps: string[] }[];
  journeysSavedAt: string | null;
  funnels: BriefFunnel[];
  revenue: BriefRevenue[];
  /** The newest seven daily reports. `pages` is null in a report that carries no feedback. */
  reports: { generatedAt: string; pages: { page: string; count: number }[] | null; failedTests: number | null; failedBuilds: number | null }[];
  code: { generatedAt: string; build: boolean | null; tests: boolean | null } | null;
  checks: { id: string; series: string; provider: string; scope: WatchScopeInput | null; note: string | null; registeredAt: string;
    nextCheckDate: string | null; finalCheckDate: string | null; readings: number; checks: number }[];
  setAside: { key: string; title: string; at: string }[];
  goal: { text: string; at: string; by: string | null } | null;
  paidDataCap: { usd: number; at: string } | null;
}

// --- derivation ------------------------------------------------------------

/** A rule's answer before its state is worked out. `release` marks evidence a
 * release can outdate; `maxAgeDays` how long it stands for the product today. */
interface Draft {
  key: string; section: BriefSection; kind: BeliefKind; statement: string; sources: BeliefSource[];
  release?: true; maxAgeDays?: number;
  by?: string; until?: string; scope?: WatchScopeInput; models?: BusinessModel[];
}

const DAY = 86_400_000;
const LISTED = 5;
/** Nightly reports are due every day, and analytics days settle a few days late. */
const NIGHTLY_DAYS = 2, ANALYTICS_DAYS = 7;
const count = (value: number) => new Intl.NumberFormat("en").format(value);
const isDay = (at: string) => /^\d{4}-\d{2}-\d{2}$/u.test(at);
const plural = (value: number, one: string, many = one + "s") => `${count(value)} ${value === 1 ? one : many}`;
const provider = (source: string) => source.slice(0, source.indexOf("/"));

function money(amountMinor: number, digits: number, currency: string): string {
  return `${currency} ${new Intl.NumberFormat("en", { minimumFractionDigits: digits, maximumFractionDigits: digits })
    .format(amountMinor / 10 ** digits)}`;
}

/** The step people leave at most, by people lost. Null when a count is missing. */
function largestDrop(steps: BriefFunnel["steps"]) {
  const pairs = steps.slice(1).map((to, index) => ({ from: steps[index]!, to }));
  if (!pairs.length || steps.some(step => step.count === null)) return null;
  return pairs.map(({ from, to }) => ({ from, to, lost: from.count! - to.count! }))
    .sort((a, b) => b.lost - a.lost)[0]!;
}

function customers(facts: BriefFacts): Draft[] {
  const found: Draft[] = [];
  const { channels } = facts;
  const top = channels?.rows[0];
  if (channels && top && top.sessions > 0) {
    found.push({ key: "customers.arrival", section: "customers", kind: "observation",
      statement: `More visits arrive through ${top.channel} than through any other channel.`,
      sources: [{ id: "ga4/traffic-acquisition", label: "Google Analytics", from: channels.windowStart, at: channels.windowEnd, scope: "All visits",
        detail: `${plural(top.sessions, "session")}, ${Math.round(top.share * 100)}% of the total` }],
      maxAgeDays: ANALYTICS_DAYS });
  }
  const journey = facts.journeys[0];
  if (journey) {
    found.push({ key: "customers.purpose", section: "customers", kind: "inference",
      statement: `Customers likely come to: ${journey.goal}.`,
      sources: [{ id: "settings/journeys", label: "Saved journey", at: facts.journeysSavedAt, scope: journey.label,
        detail: `Its last step is ${journey.steps.at(-1) ?? "not named"}` }] });
  }
  return found;
}

const earning = (family: string) => `It earns ${BUSINESS_MODELS[family as BusinessModel].earning}.`;
const PASSED = "Passed";

function business(facts: BriefFacts): Draft[] {
  const families = new Map<string, BriefRevenue[]>();
  for (const row of facts.revenue) {
    if (row.amountMinor !== null && row.family in BUSINESS_MODELS) families.set(row.family, [...families.get(row.family) ?? [], row]);
  }
  return [...families].sort(([a], [b]) => a < b ? -1 : 1).map(([family, rows]) => {
    const earns = rows.some(row => row.amountMinor !== 0);
    return { key: `business.revenue.${family}`, section: "business", kind: "observation",
      statement: earns ? earning(family) : `Its sources reported no ${BUSINESS_MODELS[family as BusinessModel].earning} in this period.`,
      sources: rows.map(row => ({ id: `${row.provider}/${row.source}`, label: row.name, from: row.from, at: row.reportedThrough, scope: "Whole product",
        detail: `${money(row.amountMinor!, row.minorDigits, row.currency)} reported` })),
      maxAgeDays: ANALYTICS_DAYS };
  });
}

function journeys(facts: BriefFacts): Draft[] {
  const found: Draft[] = facts.journeys.slice(0, LISTED).map(journey => ({
    key: `journeys.saved.${journey.id}`, section: "journeys", kind: "observation",
    statement: `${journey.label}: ${journey.steps.join(", then ")}.`,
    sources: [{ id: "settings/journeys", label: "Saved journey", at: facts.journeysSavedAt, scope: journey.label, detail: `Goal: ${journey.goal}` }] }));
  const posthog = facts.productFunnels.map((funnel): BriefFunnel => ({ id: `posthog.${funnel.id}`, label: funnel.name,
    source: { id: "posthog/funnels", label: "PostHog" }, from: funnel.windowStart, at: funnel.windowEnd, unit: "people",
    steps: funnel.steps.map(step => ({ label: step.path ? `${step.event} on ${step.path}` : step.event, count: step.people })) }));
  for (const funnel of [...facts.funnels, ...posthog].slice(0, 2 * LISTED)) {
    const start = funnel.steps[0]?.count;
    const drop = largestDrop(funnel.steps);
    if (start === undefined || start === null || !drop) continue;
    const source = { ...funnel.source, from: funnel.from, at: funnel.at, scope: funnel.label };
    const base = { key: `journeys.drop.${funnel.id}`, section: "journeys" as const, kind: "observation" as const,
      release: true as const, maxAgeDays: ANALYTICS_DAYS };
    if (start === 0) {
      found.push({ ...base, statement: `Nobody started ${funnel.label} in this period.`, sources: [{ ...source, detail: `0 ${funnel.unit} at ${funnel.steps[0]!.label}` }] });
    } else if (drop.lost > 0) {
      found.push({ ...base, statement: `In ${funnel.label}, the largest loss is between ${drop.from.label} and ${drop.to.label}.`,
        sources: [{ ...source, detail: `${count(drop.to.count!)} of ${count(drop.from.count!)} ${funnel.unit} continued` }] });
    }
  }
  const withFeedback = facts.reports.filter(report => report.pages !== null);
  const latest = withFeedback.map(report => report.generatedAt).sort().at(-1);
  if (latest) {
    const pages = new Map<string, number>();
    for (const { page, count: responses } of withFeedback.flatMap(report => report.pages!)) pages.set(page, (pages.get(page) ?? 0) + responses);
    const total = [...pages.values()].reduce((sum, value) => sum + value, 0);
    const [page, responses] = [...pages].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1))[0] ?? ["", 0];
    const over = `in ${plural(withFeedback.length, "daily report")}`;
    found.push({ key: "journeys.feedback", section: "journeys", kind: "observation", release: true, maxAgeDays: NIGHTLY_DAYS,
      statement: total ? `Customers report the most problems on ${page}.` : "The daily reports counted no negative feedback.",
      ...(total ? { scope: { page } } : {}),
      sources: [{ id: "report/feedback", label: "Customer feedback", from: withFeedback.map(report => report.generatedAt).sort()[0]!.slice(0, 10),
        at: latest.slice(0, 10), scope: total ? page : "All pages",
        detail: total ? `${count(responses)} of ${plural(total, "negative response")} ${over}` : `0 negative responses ${over}` }] });
  }
  if (facts.goal) {
    found.push({ key: "journeys.goal", section: "journeys", kind: "instruction", statement: `Current goal: ${facts.goal.text}`,
      sources: [{ id: "settings/product-goal", label: "Your goal", at: facts.goal.at, scope: "Whole product", detail: "Last changed on this date" }],
      ...(facts.goal.by ? { by: facts.goal.by } : {}) });
  }
  return found;
}

const surface = (scope: WatchScopeInput | null) =>
  !scope ? "the product" : "query" in scope ? `the page that ranks for “${scope.query}”` : scope.page;

function tests(facts: BriefFacts): Draft[] {
  if (!facts.checks.length) {
    return [{ key: "tests.none", section: "tests", kind: "observation", statement: "No change is being measured.",
      sources: [{ id: "checks/open", label: "Outcome checks", at: facts.now, scope: "Whole product", detail: "0 open checks" }] }];
  }
  return facts.checks.slice(0, 2 * LISTED).map(check => ({
    key: `tests.check.${check.id}`, section: "tests", kind: "observation",
    statement: `Measuring ${check.series} on ${surface(check.scope)}.${check.note ? ` ${check.note}` : ""}`,
    ...(check.scope ? { scope: check.scope } : {}),
    sources: [{ id: `checks/${check.id}`, label: "Outcome check", at: check.registeredAt, scope: surface(check.scope),
      detail: `${count(check.readings)} of ${plural(check.checks, "reading")} recorded` }] }));
}

function constraints(facts: BriefFacts): Draft[] {
  const found: Draft[] = facts.checks.slice(0, 2 * LISTED).map(check => ({
    key: `constraints.check.${check.id}`, section: "constraints", kind: "inference",
    statement: `Leave ${surface(check.scope)} unchanged while its check is open.`,
    ...(check.finalCheckDate ? { until: check.finalCheckDate } : {}), ...(check.scope ? { scope: check.scope } : {}),
    sources: [{ id: `checks/${check.id}`, label: "Outcome check", at: check.registeredAt, scope: surface(check.scope), detail: `Measures ${check.series}` }] }));
  const report = [...facts.reports].sort((a, b) => a.generatedAt < b.generatedAt ? 1 : -1)[0];
  for (const { part, passed, failures, noun } of [
    { part: "build", passed: facts.code?.build, failures: report?.failedBuilds, noun: "build" },
    { part: "tests", passed: facts.code?.tests, failures: report?.failedTests, noun: "test" },
  ]) {
    const disputed = passed === true && Boolean(failures);
    if (facts.code && (passed === false || disputed)) {
      found.push({ key: `constraints.code.${part}`, section: "constraints", kind: "observation", release: true, maxAgeDays: NIGHTLY_DAYS,
        statement: passed ? `The code report says the latest ${part === "build" ? "build" : "tests"} passed.` : `The latest ${part === "build" ? "build" : "tests"} failed.`,
        sources: [{ id: `code/${part}`, label: "Code report", at: facts.code.generatedAt, scope: "Repository", detail: passed ? PASSED : "Failed" }] });
    }
    if (report && failures) {
      found.push({ key: `constraints.report.${part}`, section: "constraints", kind: "observation", release: true, maxAgeDays: NIGHTLY_DAYS,
        statement: `The daily report counts failed ${noun}s.`,
        sources: [{ id: `report/${part}`, label: "Daily report", at: report.generatedAt, scope: "Whole product", detail: plural(failures, `failed ${noun}`) }] });
    }
  }
  for (const { provider: id, label, lastReadAt } of facts.refused) {
    found.push({ key: `constraints.access.${id}`, section: "constraints", kind: "observation", statement: `${label} refuses access, so its reports stop here.`,
      sources: [{ id: `${id}/access`, label, at: lastReadAt, scope: "Whole product", detail: lastReadAt ? "Last read on this date" : "Never read" }] });
  }
  if (facts.paidDataCap) {
    // Setup saves a limit before anybody chooses one, so this is read from the
    // settings and is not something a founder said.
    found.push({ key: "constraints.paid-data", section: "constraints", kind: "observation",
      statement: `Paid data stops at $${count(facts.paidDataCap.usd)} a month for the workspace.`,
      sources: [{ id: "settings/paid-data", label: "Settings", at: facts.paidDataCap.at, scope: "Workspace", detail: "Saved monthly limit" }] });
  }
  for (const finding of facts.setAside.slice(0, LISTED)) {
    found.push({ key: `constraints.set-aside.${finding.key}`, section: "constraints", kind: "instruction", statement: `Set aside: ${finding.title}`,
      sources: [{ id: "decisions/finding", label: "Recorded decision", at: finding.at, scope: "One finding", detail: "Dismissed on this product" }] });
  }
  return found;
}

function stated({ section, text, models, at, by }: FounderStatement): Draft {
  return { key: `${section}.founder`, section, kind: "instruction", statement: text, by, ...(models?.length ? { models } : {}),
    sources: [{ id: "founder/statement", label: "Founder", at, scope: "Whole product",
      detail: models?.length ? `Business model: ${models.map(model => BUSINESS_MODELS[model].label).join(", ")}` : "Stated on this page" }] };
}

/** The oldest release this evidence says nothing about. Evidence that covers
 * whole days has to reach the day after a release to include a day of it. */
function uncovered(at: string | null, facts: BriefFacts): BriefRelease | null {
  if (!at) return null;
  return facts.releases.filter(release => release.at <= facts.now
      && (isDay(at) ? release.at.slice(0, 10) >= at : Date.parse(release.at) > Date.parse(at)))
    .sort((a, b) => a.at < b.at ? -1 : 1)[0] ?? null;
}

type Evidence = Pick<Draft, "sources" | "release" | "maxAgeDays">;

/** `was` is the saved conclusion: while its evidence has not moved, the release
 * it named stays named, even after that release leaves the period read here. */
function reasons({ sources, release, maxAgeDays }: Evidence, facts: BriefFacts, was?: Belief): RecheckReason[] {
  const found: RecheckReason[] = [];
  const named = was?.sources[0]?.at === sources[0]?.at ? was?.recheck.find(reason => reason.code === "release") : undefined;
  const newer = release && sources.map(source => uncovered(source.at, facts)).find(Boolean);
  if (named) found.push(named);
  else if (newer) found.push({ code: "release", ...newer });
  if (maxAgeDays === undefined) return found;
  for (const { id, label, at } of sources) {
    const refused = facts.refused.find(row => row.provider === provider(id));
    if (refused) found.push({ code: "refused", label, at: refused.lastReadAt });
    else if (facts.off.includes(provider(id))) found.push({ code: "off", label });
    else if (at && Date.parse(facts.now) - Date.parse(at) > maxAgeDays * DAY) found.push({ code: "old", label, at });
  }
  return found;
}

/** Whether a conclusion that no rule draws now ended, or lost its source. */
function lostItsSource(key: string, facts: BriefFacts): boolean {
  if (key === "customers.arrival" || key === "journeys.feedback" || key.startsWith("business.revenue.")) return true;
  if (key.startsWith("journeys.drop.posthog.")) return true;
  if (key.startsWith("journeys.drop.")) return facts.journeys.some(journey => key === `journeys.drop.${journey.id}`);
  if (key === "constraints.code.build") return facts.code?.build == null;
  if (key === "constraints.code.tests") return facts.code?.tests == null;
  return key.startsWith("constraints.report.") && !facts.reports.length;
}

/** What a rule attached to a conclusion, kept for one carried from a saved version. */
function evidenceOf(belief: Belief): Evidence {
  const nightly = /^(?:journeys\.feedback|constraints\.(?:code|report)\.)/u.test(belief.key);
  return { sources: belief.sources, maxAgeDays: nightly ? NIGHTLY_DAYS : ANALYTICS_DAYS,
    ...(nightly || belief.key.startsWith("journeys.drop.") ? { release: true as const } : {}) };
}

function disagreements(beliefs: readonly Belief[]): [string, string][] {
  const pairs: [string, string][] = [];
  const model = beliefs.find(belief => belief.key === "business.founder");
  if (model?.models?.length) {
    for (const belief of beliefs) {
      const family = /^business\.revenue\.(.+)$/u.exec(belief.key)?.[1];
      if (!family) continue;
      const earns = belief.statement === earning(family);
      if (earns !== model.models.includes(family as BusinessModel)) pairs.push([model.key, belief.key]);
    }
  }
  for (const part of ["build", "tests"]) {
    const code = beliefs.find(belief => belief.key === `constraints.code.${part}`);
    const report = beliefs.find(belief => belief.key === `constraints.report.${part}`);
    if (code && report && code.sources[0]?.detail === PASSED) pairs.push([code.key, report.key]);
  }
  return pairs;
}

const ANSWERS: Record<BriefSection, string> = {
  customers: "Connect Google Analytics to see how visits arrive, save a journey, or state who this product serves.",
  business: "Connect a revenue source, or state how this product earns money.",
  journeys: "Save a journey on the Journeys tab, or include customer feedback in the daily report.",
  tests: "Open an outcome check when a change ships.",
  constraints: "No check, failure or saved limit applies. State one if something has to stay as it is.",
};

/** The brief the stored facts support now, read against the last saved one.
 * `prior` is never changed: a conclusion whose source went missing keeps its
 * own statement, dates and evidence, and is marked for another look. */
export function reviseBrief(prior: Brief | null, facts: BriefFacts, statements: readonly FounderStatement[]): Brief {
  const before = new Map((prior?.beliefs ?? []).map(belief => [belief.key, belief]));
  const drafts = [...statements.map(stated), ...customers(facts), ...business(facts), ...journeys(facts), ...tests(facts), ...constraints(facts)];
  const beliefs = drafts.map(({ release, maxAgeDays, ...draft }): Belief => {
    const was = before.get(draft.key);
    const same = was?.statement === draft.statement;
    const replaced = !was ? undefined : same ? was.replaced
      : { kind: was.kind, statement: was.statement, sources: was.sources, since: was.since };
    return { ...draft, since: same ? was.since : draft.kind === "instruction" ? draft.sources[0]!.at ?? facts.now : facts.now,
      recheck: reasons({ sources: draft.sources, release, maxAgeDays }, facts, was), contradictedBy: [], ...(replaced ? { replaced } : {}) };
  });
  const drawn = new Set(beliefs.map(belief => belief.key));
  for (const belief of before.values()) {
    if (drawn.has(belief.key) || !lostItsSource(belief.key, facts)) continue;
    const known = reasons(evidenceOf(belief), facts, belief);
    beliefs.push({ ...belief, carried: true, contradictedBy: [], recheck: [...known, ...(known.some(reason => reason.code === "refused" || reason.code === "off") ? []
      : [{ code: "missing" as const, label: belief.sources[0]?.label ?? "Its source" }])] });
  }
  const conflicts = disagreements(beliefs);
  for (const belief of beliefs) {
    belief.contradictedBy = conflicts.flatMap(([a, b]) => a === belief.key ? [b] : b === belief.key ? [a] : []);
  }
  beliefs.sort((a, b) => BRIEF_SECTIONS.indexOf(a.section) - BRIEF_SECTIONS.indexOf(b.section));
  return { asOf: facts.now, beliefs, conflicts,
    unknown: BRIEF_SECTIONS.filter(section => !beliefs.some(belief => belief.section === section)).map(section => ({ section, answer: ANSWERS[section] })) };
}

const doubts = (belief: Belief) => JSON.stringify([belief.recheck, belief.contradictedBy]);

/** How a newer brief differs from an older one, in conclusions rather than in
 * figures. Empty when a new version would say nothing new. */
export function briefChanges(prior: Brief | null, next: Brief): BriefChange[] {
  const before = new Map((prior?.beliefs ?? []).map(belief => [belief.key, belief]));
  const changes = next.beliefs.flatMap((belief): BriefChange[] => {
    const { key, section, statement } = belief;
    const was = before.get(key);
    if (!was) return [{ key, section, change: "new", statement }];
    if (was.statement !== statement) return [{ key, section, change: "replaced", statement, was: was.statement }];
    if (doubts(was) === doubts(belief)) {
      return JSON.stringify(was.models) === JSON.stringify(belief.models) ? [] : [{ key, section, change: "replaced", statement, was: statement }];
    }
    return [{ key, section, statement, change: belief.contradictedBy.length ? "contradicted" : belief.recheck.length ? "recheck" : "settled" }];
  });
  const kept = new Set(next.beliefs.map(belief => belief.key));
  return [...changes, ...[...before.values()].filter(belief => !kept.has(belief.key))
    .map(({ key, section, statement }): BriefChange => ({ key, section, change: "ended", statement }))];
}

// --- what depends on a conclusion -------------------------------------------

type Finding = Pick<ExecutiveInsight, "key" | "title" | "sources" | "revenue" | "scope">;
export interface Dependent { key: string; title: string; why: string }

const sameScope = (a: WatchScopeInput, b: WatchScopeInput) =>
  "query" in a ? "query" in b && a.query === b.query : "page" in b && a.page === b.page;

/** The product's listed recommendations that rest on a conclusion: the same
 * report, the same page or search, or an estimate priced from its revenue. */
export function dependents(belief: Belief, findings: readonly Finding[]): Dependent[] {
  const reports = new Set(belief.sources.map(source => source.id));
  return findings.flatMap(({ key, title, sources, revenue, scope }) => {
    const why = sources.some(source => reports.has(source)) ? "Uses the same report"
      : scope && belief.scope && sameScope(scope, belief.scope) ? ("page" in scope ? "Is about the same page" : "Is about the same search")
      : revenue && belief.key.startsWith("business.revenue.") ? "Its estimate uses this product’s revenue" : null;
    return why ? [{ key, title, why }] : [];
  });
}

/** The recommendations either side of a disagreement carries. */
export function conflictDependents(pair: readonly string[], beliefs: readonly Belief[], findings: readonly Finding[]): Dependent[] {
  const found = beliefs.filter(belief => pair.includes(belief.key)).flatMap(belief => dependents(belief, findings));
  return [...new Map(found.map(row => [row.key, row])).values()];
}
