import { describe, expect, it } from "vitest";
import { applyBotCorrections, type BotDay, type BotGroup, type BotReport } from "@noticeos/contract/bot-detector";
import { botCorrections, botDecisionKey } from "@noticeos/contract/bot-corrections";
import { botAnswer, readBotAnswer, readBotDays, readBotReport } from "../shared/bot-detector";
import type { AssetDecision, HandoffTask } from "../shared/asset-detail";
import type { AnnotationItem } from "../shared/annotations";
import { placeCallouts } from "@/components/surface/HeroChart";
import { botFixHandoff, botFixText, isFixable, type FixableBot } from "@/lib/bot-fix-task";
import { taskHandoffPrefill } from "@/lib/task-handoff";
import {
  botHeadline, ceilPercent, floorPercent, roundPercent, shareSentence, whenItCame, withoutBots,
} from "@/routes/asset-detail/bot-figures";
import { botFixes } from "@/routes/asset-detail/bot-fixes";
import { exampleBotReport, exampleDays, exampleSite, exampleVisitors, type ExampleVisits } from "../../../scripts/demo-bot-visits.mts";

const END = "2026-07-04";
const report = (over: Partial<ExampleVisits> = {}) => exampleBotReport({ ...exampleSite(END), ...over });
const site = report();
const decision = (id: string, status: "marked" | "dismissed"): AssetDecision => ({
  kind: "finding", key: botDecisionKey(id), status, decidedAt: `${END}T10:00:00.000Z`, updatedAt: `${END}T10:00:00.000Z`,
});
const bots = (from: BotReport) => from.groups.filter((group) => group.verdict === "bot");
const burst = site.groups.find((group) => group.name === "Mac with a square screen")!;

describe("the site's current answer", () => {
  it("splits the days with device data into four parts that add up, over the last 28 days", () => {
    const { parts, state, from, to } = botAnswer(site);
    expect(state).toBe("bots");
    expect([from, to, parts!.days]).toEqual(["2026-06-07", END, 28]);
    expect(parts!.people + parts!.notChecked + parts!.unclear + parts!.bots).toBe(parts!.visits);
    expect(parts!.notChecked).toBeGreaterThan(0);
  });

  it("starts after a large bot left, and names it, so a gone bot is not the headline", () => {
    const left = report({ crowds: [], visitors: [
      { ...exampleVisitors(END, 1400)[1]!, visits: (date) => (date < "2026-06-24" ? 400 : 0) },
      { ...exampleVisitors(END, 1400)[2]!, visits: () => 60 },
    ] });
    const answer = botAnswer(left);
    expect(answer.left).toMatchObject({ name: "Phone screen on a computer", lastSeen: "2026-06-23" });
    expect(answer.from).toBe("2026-06-24");
    // The other bot is still there, so the site is not free of bots.
    expect(answer.state).toBe("bots");
    expect(answer.parts!.bots).toBe(11 * 60);
  });

  it("leaves a day that GA4 cut out of every share, and names it", () => {
    const cut = structuredClone(site);
    const day = cut.days.at(-6)!;
    day.truncated = true;
    const whole = botAnswer(site).parts!;
    const answer = botAnswer(cut);
    expect(answer.parts!.cut).toEqual([day.date]);
    expect(answer.parts!.visits).toBe(whole.visits - day.visits);
    expect(answer.shares.find((share) => share.date === day.date)!.share).toBeNull();
  });

  it("says unknown, never none, without device data, with too few visits and without a report", () => {
    expect(botAnswer(report({ devicesFrom: "2027-01-01", visitors: [], crowds: [] })).state).toBe("cannot-tell");
    const few = botAnswer(exampleBotReport({ days: exampleDays(END, 45, 1) }));
    expect(few.state).toBe("few");
    expect(botHeadline(few)).toBe("Too few visits to tell");
    expect(readBotAnswer(null, [])).toBeNull();
    expect(readBotDays(null, [])).toBeNull();
  });

  it("reads only a report it understands", () => {
    expect(readBotReport(JSON.stringify(site))).toEqual(JSON.parse(JSON.stringify(site)));
    for (const bad of [null, "", "{", "null", JSON.stringify({ ...site, version: 2 }), JSON.stringify({ ...site, groups: null })]) {
      expect(readBotReport(bad)).toBeNull();
    }
  });
});

describe("a person's corrections", () => {
  it("reads marked as a bot and dismissed as people, and no other finding", () => {
    expect(botCorrections([decision("a", "marked"), decision("b", "dismissed"), { ...decision("c", "marked"), key: "search-riser" }]))
      .toEqual([{ id: "a", verdict: "bot" }, { id: "b", verdict: "people" }]);
  });

  it("moves the visits in every reading, and leaving the correction out undoes it", () => {
    const before = readBotAnswer(site, [])!;
    const after = readBotAnswer(site, [decision(burst.id, "dismissed")])!;
    expect(after.parts!.bots).toBeLessThan(before.parts!.bots);
    expect(after.parts!.people - before.parts!.people).toBe(before.parts!.bots - after.parts!.bots);
    expect(after.parts!.visits).toBe(before.parts!.visits);
    expect(after.burst).toBeNull();
    const total = (days: readonly BotDay[] | null) => days!.reduce((sum, day) => sum + (day.bots ?? 0), 0);
    expect(total(readBotDays(site, [decision(burst.id, "dismissed")]))).toBe(total(readBotDays(site, [])) - burst.visits);
    expect(readBotAnswer(site, [])).toEqual(before);
  });

  it("holds for the next day's report, because the group keeps its id", () => {
    const next = exampleBotReport({ ...exampleSite(END), days: exampleDays("2026-07-05", 45, 1400) });
    expect(readBotAnswer(next, [decision(burst.id, "dismissed")])!.burst).toBeNull();
    expect(readBotAnswer(next, [])!.burst).not.toBeNull();
  });
});

describe("rounding and words", () => {
  it("never rounds a floor up or a ceiling down", () => {
    expect([floorPercent(89, 1000), floorPercent(9, 1000), floorPercent(4, 10_000), floorPercent(0, 10)]).toEqual(["8%", "0.9%", null, null]);
    expect([ceilPercent(901, 1000), ceilPercent(9984, 10_000), ceilPercent(99_999, 100_000), ceilPercent(10, 10), ceilPercent(1, 0)])
      .toEqual(["91%", "99.9%", null, "100%", null]);
    expect([roundPercent(1, 1000), roundPercent(999, 1000), roundPercent(1, 0)]).toEqual(["under 1%", "over 99%", null]);
  });

  it("says a small share is under 1% and only a measured nothing is none", () => {
    const day = (date: string, share: number | null) => ({ date, share, provisional: false });
    expect(shareSentence([day("2026-07-01", 0.42), day("2026-07-02", 0.004), day("2026-07-03", 0.079), day("2026-07-04", null)]))
      .toMatchObject({ peak: "42% on Jul 1.", rest: "Under 1% to 7% on the other days." });
    expect(shareSentence([day("2026-07-01", 0.42), day("2026-07-02", 0)])!.rest).toBe("None found on the other days.");
    expect(shareSentence([day("2026-07-01", null), day("2026-07-02", 0)])).toBeNull();
  });

  it("does not call a site clear while some of its visits are unclear", () => {
    const answer = botAnswer(site);
    const none = { ...answer, state: "none" as const };
    expect(botHeadline(none)).toBe("No clear bots found");
    expect(botHeadline({ ...none, parts: { ...answer.parts!, unclear: 0 } })).toBe("No bots found");
  });

  it("tells a burst from a daily visitor", () => {
    expect(whenItCame(burst, "2026-06-07", END, 28)).toMatch(/^[\d,]+ on Jun 29, \d+ on all other days$/);
    const daily = bots(site).find((group) => group.name === "iPhone or iPad with a computer screen")!;
    expect(whenItCame(daily, "2026-06-07", END, 28)).toMatch(/^Every day, \d+ to \d+ visits$/);
  });
});

describe("People only", () => {
  it("counts only days whose bots are known, and what stays in", () => {
    const left = withoutBots(report({ devicesFrom: "2026-06-30" }).days, 28)!;
    expect([left.from, left.to, left.length]).toEqual(["2026-06-30", END, 5]);
    expect(left.visits - left.bots).toBe(left.days.reduce((sum, day) => sum + day.people! + day.unclear! + day.notChecked, 0));
    expect(withoutBots(report({ devicesFrom: "2027-01-01", visitors: [], crowds: [] }).days, 28)).toBeNull();
    expect(withoutBots([], 28)).toBeNull();
  });
});

describe("the fix task", () => {
  const fixable = bots(site).find((group): group is FixableBot => group.id === burst.id && isFixable(group))!;
  const handoff = botFixHandoff(fixable, { id: "meadow.example", name: "Meadow Board" }, "https://notice.example/assets/meadow.example/bot-detector");

  it("stands alone: the rule, who it could affect, the tests, the limits and the approval", () => {
    const text = botFixText(handoff);
    for (const part of [fixable.fix.text, fixable.fix.affected, ...fixable.fix.tests, "Nobody is blocked", "Every visitor gets the same page",
      "needs the owner's approval", "- Screen resolution is `1366x1366`", "- Browser is `Chrome`", "Do not add the browser version"]) {
      expect(text).toContain(part);
    }
    // The version is evidence, and never a condition.
    const rule = text.slice(text.indexOf("## The rule"), text.indexOf("## Why Notice"));
    expect(rule).not.toMatch(/\d+\.0\.0\.0/);
  });

  it("carries the whole text and the checks into the task form", () => {
    const prefill = taskHandoffPrefill(handoff)!;
    expect(prefill.description).toContain(fixable.fix.affected);
    expect(prefill.acceptance).toContain("still counted");
  });

  it("offers nothing without a safe rule, or for a group that a person called people", () => {
    const refused = { ...burst, fix: { ...burst.fix, safety: "none" as const, conditions: null } };
    expect(isFixable(refused)).toBe(false);
    const [corrected] = applyBotCorrections({ ...site, groups: [burst] }, [{ id: burst.id, verdict: "people" }]).groups as [BotGroup];
    expect(isFixable(corrected)).toBe(false);
  });
});

describe("after a fix", () => {
  const task = (over: Partial<HandoffTask> = {}): HandoffTask => ({
    kind: "finding", key: botDecisionKey(burst.id), rule: botDecisionKey(burst.id), taskId: "med-12", status: "closed", closedAt: "2026-06-30T18:00:00Z", ...over,
  });
  const release = (at: string, note: string): AnnotationItem => ({ id: 1, at, kind: "deploy", ref: null, note });

  it("takes the date from the release that names the task, and otherwise from the closed task", () => {
    const named = botFixes(site, [task()], [release("2026-06-22T15:00:00Z", "Refs: med-12"), release("2026-06-25T15:00:00Z", "Refs: med-99")], "UTC");
    expect(named.fixed).toMatchObject([{ on: "2026-06-22", source: "release", group: { id: burst.id } }]);
    expect(botFixes(site, [task()], [], "UTC").fixed).toMatchObject([{ on: "2026-06-30", source: "task" }]);
  });

  it("says still there, too early, and gone, with the days it compared", () => {
    const daily = bots(site).find((group) => group.name === "iPhone or iPad with a computer screen")!;
    const at = (closedAt: string) => botFixes(site, [task({ key: botDecisionKey(daily.id), closedAt })], [], "UTC").fixed[0]!.result;
    expect(at("2026-06-20T18:00:00Z")).toMatchObject({ state: "still-here", before: { visits: expect.any(Number) }, after: { visits: expect.any(Number) } });
    expect(at("2026-07-03T18:00:00Z").state).toBe("too-early");
    const left = report({ crowds: [], visitors: [{ ...exampleVisitors(END, 1400)[1]!, visits: (date) => (date < "2026-06-24" ? 400 : 0) }] });
    const gone = botFixes(left, [task({ key: botDecisionKey(left.groups[0]!.id), closedAt: "2026-06-24T01:00:00Z" })], [], "UTC").fixed[0]!.result;
    expect(gone).toMatchObject({ state: "gone", after: { visits: 0 } });
  });

  it("keeps an open task apart, and ignores other findings and unread tasks", () => {
    const open = botFixes(site, [task({ status: "open", closedAt: null }), task({ key: "search-riser" })], [], "UTC");
    expect(open.fixed).toEqual([]);
    expect([...open.open.keys()]).toEqual([burst.id]);
    expect(botFixes(site, null, [], "UTC")).toEqual({ fixed: [], open: new Map() });
  });
});

describe("notes above the chart", () => {
  const domain = exampleDays(END, 28, 1).map((day) => day.date);
  const note = (from: string, to = from) => ({ from, to, title: from, text: "" });

  it("places two notes without overlap, clamps to the days drawn, and lists the one without room", () => {
    const placed = placeCallouts(domain, [note("2026-06-29"), note("2026-06-15", "2026-06-17")]);
    expect(placed).toHaveLength(2);
    expect(placeCallouts(domain, [note("2026-05-30", "2026-06-08")])).toHaveLength(1);
    expect(placeCallouts(domain, [note("2026-06-29"), note("2026-06-28")])).toHaveLength(1);
    expect(placeCallouts(domain, [note("2026-05-01")])).toEqual([]);
  });
});
