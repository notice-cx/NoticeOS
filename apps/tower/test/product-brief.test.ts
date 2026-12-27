// @vitest-environment node
import { describe, expect, it } from "vitest";
import { briefChanges, conflictDependents, dependents, reviseBrief, type Belief, type Brief, type BriefFacts, type FounderStatement } from "@shared/product-brief";

const NOW = "2026-03-20T09:00:00.000Z";
const EMPTY: BriefFacts = {
  now: NOW, releases: [], refused: [], off: [], channels: null, productFunnels: [], journeys: [], journeysSavedAt: null, funnels: [],
  revenue: [], reports: [], code: null, checks: [], setAside: [], goal: null, paidDataCap: null,
};
const JOURNEY = { id: "order", label: "First order", goal: "Place a first order", steps: ["Open the menu", "Start checkout", "Confirm"] };
const funnel = (counts: (number | null)[], at = "2026-03-18"): BriefFacts["funnels"][number] => ({
  id: "order", label: "First order", source: { id: "ga4/journeys", label: "Google Analytics" }, from: "2026-02-19", at, unit: "people",
  steps: JOURNEY.steps.map((label, index) => ({ label, count: counts[index]! })) });
const ads = (amountMinor: number | null, reportedThrough = "2026-03-18"): BriefFacts["revenue"][number] => ({
  provider: "mediavine", source: "mediavine", name: "Mediavine ad revenue", family: "ads", currency: "USD", from: "2026-02-19", reportedThrough, amountMinor, minorDigits: 2 });
const report = (generatedAt: string, pages: { page: string; count: number }[] | null, failedTests: number | null = null) =>
  ({ generatedAt, pages, failedTests, failedBuilds: null });
const facts = (part: Partial<BriefFacts>): BriefFacts => ({ ...EMPTY, ...part });
const read = (part: Partial<BriefFacts>, prior: Brief | null = null, statements: FounderStatement[] = []) => reviseBrief(prior, facts(part), statements);
const at = (brief: Brief, key: string): Belief => {
  const belief = brief.beliefs.find(row => row.key === key);
  if (!belief) throw new Error(`no conclusion ${key} in ${brief.beliefs.map(row => row.key).join(", ")}`);
  return belief;
};
const says = (section: FounderStatement["section"], text: string, models?: FounderStatement["models"]): FounderStatement =>
  ({ section, text, at: "2026-03-01T10:00:00.000Z", by: "person-a", ...(models ? { models } : {}) });

describe("what a brief concludes", () => {
  it("says a section is not known, and what would answer it, instead of inventing a customer or a business model", () => {
    const brief = read({});
    expect(brief.unknown.map(row => row.section)).toEqual(["customers", "business", "journeys", "constraints"]);
    expect(brief.unknown.every(row => row.answer.length > 20)).toBe(true);
    expect(at(brief, "tests.none").statement).toBe("No change is being measured.");
    expect(brief.beliefs).toHaveLength(1);
  });

  it("keeps a founder's words, what was observed and what is inferred apart", () => {
    const brief = read({ journeys: [JOURNEY], journeysSavedAt: NOW, channels: { windowStart: "2026-02-19", windowEnd: "2026-03-18", provisionalDates: [],
      rows: [{ channel: "Organic Search", sessions: 620, share: 0.62 }] } }, null, [says("customers", "Families who order on a phone.")]);
    expect(at(brief, "customers.founder")).toMatchObject({ kind: "instruction", statement: "Families who order on a phone.", by: "person-a", since: "2026-03-01T10:00:00.000Z" });
    expect(at(brief, "customers.arrival")).toMatchObject({ kind: "observation", sources: [{ from: "2026-02-19", at: "2026-03-18", scope: "All visits", detail: "620 sessions, 62% of the total" }] });
    expect(at(brief, "customers.purpose")).toMatchObject({ kind: "inference" });
  });

  it("reads a measured zero as zero and an unreported period as unknown", () => {
    expect(at(read({ revenue: [ads(0)] }), "business.revenue.ads").statement).toBe("Its sources reported no ad revenue in this period.");
    expect(read({ revenue: [ads(null)] }).unknown.map(row => row.section)).toContain("business");
    expect(at(read({ reports: [report("2026-03-20T02:00:00.000Z", [])] }), "journeys.feedback").statement).toBe("The daily reports counted no negative feedback.");
    expect(read({ reports: [report("2026-03-20T02:00:00.000Z", null)] }).beliefs.some(row => row.key === "journeys.feedback")).toBe(false);
    expect(read({ journeys: [JOURNEY], funnels: [funnel([100, null, 20])] }).beliefs.some(row => row.key === "journeys.drop.order")).toBe(false);
  });

  it("names the step people leave at and the page they report", () => {
    const brief = read({ journeys: [JOURNEY], funnels: [funnel([400, 120, 90])],
      reports: [report("2026-03-20T02:00:00.000Z", [{ page: "/checkout", count: 6 }, { page: "/menu", count: 1 }]), report("2026-03-19T02:00:00.000Z", [{ page: "/checkout", count: 3 }])] });
    expect(at(brief, "journeys.drop.order")).toMatchObject({ statement: "In First order, the largest loss is between Open the menu and Start checkout.", recheck: [],
      sources: [{ detail: "120 of 400 people continued" }] });
    expect(at(brief, "journeys.feedback")).toMatchObject({ statement: "Customers report the most problems on /checkout.",
      sources: [{ detail: "9 of 10 negative responses in 2 daily reports", from: "2026-03-19", at: "2026-03-20" }] });
  });

  it("holds the measured page as it is until its check ends", () => {
    const brief = read({ checks: [{ id: "w1", provider: "gsc", series: "Google clicks", scope: { page: "/menu" }, note: "Shorter menu title", registeredAt: "2026-03-10T00:00:00.000Z",
      nextCheckDate: "2026-03-24", finalCheckDate: "2026-04-07", readings: 1, checks: 3 }] });
    expect(at(brief, "tests.check.w1")).toMatchObject({ statement: "Measuring Google clicks on /menu. Shorter menu title", sources: [{ detail: "1 of 3 readings recorded" }] });
    expect(at(brief, "constraints.check.w1")).toMatchObject({ kind: "inference", until: "2026-04-07", statement: "Leave /menu unchanged while its check is open." });
  });
});

describe("what makes a conclusion need another look", () => {
  const measured = { journeys: [JOURNEY], journeysSavedAt: NOW, funnels: [funnel([400, 120, 90])], revenue: [ads(12_345)] };
  const release = { at: "2026-03-19T12:00:00.000Z", label: "Release ab12cd3" };

  it("marks only what a release can change, and leaves the saved version as it was", () => {
    const first = read(measured);
    const kept = structuredClone(first);
    const next = read({ ...measured, releases: [release] }, first);
    expect(at(next, "journeys.drop.order").recheck).toEqual([{ code: "release", ...release }]);
    expect(at(next, "business.revenue.ads").recheck).toEqual([]);
    expect(briefChanges(first, next)).toEqual([{ key: "journeys.drop.order", section: "journeys", change: "recheck", statement: at(first, "journeys.drop.order").statement }]);
    expect(first).toEqual(kept);
  });

  it("settles once the evidence covers a full day after the release, and names the first release it misses", () => {
    const releases = [{ at: "2026-03-20T08:00:00.000Z", label: "Release ef45678" }, release];
    const doubted = read({ ...measured, releases }, null);
    expect(at(doubted, "journeys.drop.order").recheck).toEqual([{ code: "release", ...release }]);
    const covered = read({ ...measured, now: "2026-03-23T09:00:00.000Z", releases, funnels: [funnel([500, 130, 95], "2026-03-21")] }, doubted);
    expect(at(covered, "journeys.drop.order").recheck).toEqual([]);
    expect(briefChanges(doubted, covered).map(row => row.change)).toEqual(["settled"]);
  });

  it("ignores a release dated after the moment it is read", () => {
    expect(at(read({ ...measured, releases: [{ at: "2026-03-21T00:00:00.000Z", label: "Release later" }] }), "journeys.drop.order").recheck).toEqual([]);
  });

  it("keeps the statement, dates and evidence of a conclusion whose source is gone", () => {
    const first = read(measured);
    const later = read({ now: "2026-03-22T09:00:00.000Z", journeys: [JOURNEY], journeysSavedAt: NOW }, first);
    expect(at(later, "business.revenue.ads")).toEqual({ ...at(first, "business.revenue.ads"), carried: true, recheck: [{ code: "missing", label: "Mediavine ad revenue" }] });
    expect(at(later, "journeys.drop.order").recheck).toEqual([{ code: "missing", label: "Google Analytics" }]);
    expect(briefChanges(first, later).map(row => row.change)).toEqual(["recheck", "recheck"]);
    // Reading it again an hour later says nothing new, so it saves nothing.
    expect(briefChanges(later, read({ now: "2026-03-22T10:00:00.000Z", journeys: [JOURNEY], journeysSavedAt: NOW }, later))).toEqual([]);
  });

  it("says a source refused access, was turned off, or stopped reporting", () => {
    const reasons = (part: Partial<BriefFacts>) => at(read({ ...measured, ...part }), "business.revenue.ads").recheck;
    expect(reasons({ refused: [{ provider: "mediavine", label: "Mediavine", lastReadAt: "2026-03-18T12:00:00.000Z" }] }))
      .toEqual([{ code: "refused", label: "Mediavine ad revenue", at: "2026-03-18T12:00:00.000Z" }]);
    expect(reasons({ off: ["mediavine"] })).toEqual([{ code: "off", label: "Mediavine ad revenue" }]);
    expect(reasons({ revenue: [ads(12_345, "2026-03-02")] })).toEqual([{ code: "old", label: "Mediavine ad revenue", at: "2026-03-02" }]);
  });

  it("ends a conclusion about a journey that was removed instead of holding it open", () => {
    const first = read(measured);
    const next = read({ revenue: [ads(12_345)] }, first);
    expect(next.beliefs.some(row => row.key.startsWith("journeys."))).toBe(false);
    expect(briefChanges(first, next)).toContainEqual(expect.objectContaining({ key: "journeys.drop.order", change: "ended" }));
  });

  it("replaces a statement and keeps the one it replaced with its own evidence", () => {
    const first = read(measured);
    const next = read({ ...measured, now: "2026-03-22T09:00:00.000Z", funnels: [funnel([400, 380, 90], "2026-03-20")] }, first);
    expect(at(next, "journeys.drop.order")).toMatchObject({ since: "2026-03-22T09:00:00.000Z",
      statement: "In First order, the largest loss is between Start checkout and Confirm.",
      replaced: { statement: at(first, "journeys.drop.order").statement, sources: [{ at: "2026-03-18", detail: "120 of 400 people continued" }], since: NOW } });
    expect(briefChanges(first, next)).toContainEqual(expect.objectContaining({ key: "journeys.drop.order", change: "replaced", was: at(first, "journeys.drop.order").statement }));
  });

  it("does not count new figures behind the same statement as a change", () => {
    const first = read(measured);
    const next = read({ ...measured, now: "2026-03-21T09:00:00.000Z", funnels: [funnel([460, 130, 101], "2026-03-19")], revenue: [ads(13_000, "2026-03-19")] }, first);
    expect(briefChanges(first, next)).toEqual([]);
    expect(at(next, "journeys.drop.order").since).toBe(NOW);
  });
});

describe("evidence that disagrees", () => {
  it("shows a stated business model and the revenue that disputes it together", () => {
    const brief = read({ revenue: [ads(12_345)] }, null, [says("business", "People pay for a plan.", ["subs"])]);
    expect(brief.conflicts).toEqual([["business.founder", "business.revenue.ads"]]);
    expect(at(brief, "business.founder").contradictedBy).toEqual(["business.revenue.ads"]);
    expect(at(brief, "business.revenue.ads").contradictedBy).toEqual(["business.founder"]);
  });

  it("disputes a stated model its own source measured at zero, and not one nobody measures", () => {
    expect(read({ revenue: [ads(0)] }, null, [says("business", "Ads.", ["ads"])]).conflicts).toHaveLength(1);
    expect(read({ revenue: [ads(12_345)] }, null, [says("business", "Ads and plans.", ["ads", "subs"])]).conflicts).toEqual([]);
    expect(read({ revenue: [ads(12_345)] }, null, [says("business", "It earns from everything.")]).conflicts).toEqual([]);
    expect(read({ revenue: [ads(1)] }, null, [says("business", "Nothing yet.", ["none"])]).conflicts).toHaveLength(1);
  });

  it("shows a code report that passed beside a daily report that counts failures", () => {
    const code = { generatedAt: "2026-03-20T03:00:00.000Z", build: true, tests: true };
    const brief = read({ code, reports: [report("2026-03-20T02:00:00.000Z", null, 2)] });
    expect(brief.conflicts).toEqual([["constraints.code.tests", "constraints.report.tests"]]);
    expect(read({ code }).beliefs.some(row => row.key.startsWith("constraints.code"))).toBe(false);
    expect(read({ code: { ...code, tests: false }, reports: [report("2026-03-20T02:00:00.000Z", null, 2)] }).conflicts).toEqual([]);
  });

  it("lists the recommendations each side carries, by the report, the page or the revenue they rest on", () => {
    const finding = (key: string, part: object = {}) => ({ key, title: `Finding ${key}`, sources: ["gsc/page"], ...part });
    const findings = [finding("a", { sources: ["mediavine/mediavine"] }), finding("b", { revenue: { perMonth: 40, currency: "USD", rate: 1 } }),
      finding("c", { scope: { page: "/checkout" } }), finding("d")];
    const brief = read({ revenue: [ads(12_345)], reports: [report("2026-03-20T02:00:00.000Z", [{ page: "/checkout", count: 6 }])] }, null, [says("business", "Plans.", ["subs"])]);
    expect(dependents(at(brief, "journeys.feedback"), findings)).toEqual([{ key: "c", title: "Finding c", why: "Is about the same page" }]);
    expect(conflictDependents(brief.conflicts[0]!, brief.beliefs, findings).map(row => row.key)).toEqual(["a", "b"]);
    expect(dependents(at(brief, "business.founder"), findings)).toEqual([]);
  });
});
