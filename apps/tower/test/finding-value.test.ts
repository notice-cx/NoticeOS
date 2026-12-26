import { describe, expect, it } from "vitest";
import type { ExecutiveInsight } from "../shared/asset-detail";
import { hiddenFindings, valueFindings } from "../shared/finding-value";
import type { RevenueRates } from "../shared/revenue-rates";
import { FINDING_TRAFFIC } from "@noticeos/contract/finding-traffic";

const RATES: RevenueRates = {
  from: "2026-08-02", to: "2026-08-29", currency: "USD", perThousandPageViews: 12.5, perSession: 0.04,
  missingDays: { revenue: 0, pageViews: 0, sessions: 0 },
};

const finding = (key: string, over: Partial<ExecutiveInsight> = {}): ExecutiveInsight => ({
  key, kind: "recommendation", title: key, summary: "", whyItMatters: "", primary: { value: "1", label: "Searches" }, confidence: "high",
  windowStart: "2026-08-02", windowEnd: "2026-08-29", evidence: [], sources: [], caveat: "", ...over,
});
const visits = (perMonth: number) => ({ unit: "sessions" as const, perMonth, basis: "How it was reached." });
const views = (perMonth: number) => ({ unit: "pageViews" as const, perMonth, basis: "How it was reached." });
const keys = (items: ExecutiveInsight[]) => items.map((item) => item.key);

describe("a finding's estimated money", () => {
  it("is its visits at revenue per session, or its page views at revenue per 1,000", () => {
    const [first, second] = valueFindings([finding("search", { traffic: visits(1000) }), finding("landing", { traffic: views(3000) })], RATES);
    expect(first!.revenue).toEqual({ perMonth: 40, currency: "USD", rate: 0.04 });
    expect(second!.revenue).toEqual({ perMonth: 38, currency: "USD", rate: 12.5 });
  });

  it("keeps cents under ten, in the currency's own smallest unit", () => {
    const small = [finding("small", { traffic: visits(56) })];
    expect(valueFindings(small, RATES)[0]!.revenue!.perMonth).toBe(2.24);
    expect(valueFindings(small, { ...RATES, currency: "JPY" })[0]!.revenue!.perMonth).toBe(2);
  });

  it("orders by that money, then by traffic, then by the most severe kind", () => {
    const items = [
      finding("insight", { kind: "insight" }), finding("warning", { kind: "warning" }),
      finding("ten", { traffic: visits(250) }), finding("forty", { kind: "insight", traffic: visits(1000) }),
      finding("thirty-eight", { traffic: views(3000) }),
    ];
    expect(keys(valueFindings(items, RATES))).toEqual(["forty", "thirty-eight", "ten", "warning", "insight"]);
  });

  it("is absent without a revenue source, and the order is by traffic", () => {
    const items = [finding("few", { traffic: visits(250) }), finding("warning", { kind: "warning" }), finding("many", { traffic: visits(1000) })];
    for (const rates of [null, { ...RATES, currency: null, perSession: null, perThousandPageViews: null }]) {
      const valued = valueFindings(items, rates);
      expect(keys(valued)).toEqual(["many", "few", "warning"]);
      expect(valued.every((item) => item.revenue === undefined)).toBe(true);
    }
  });

  it("is absent when refunds outweigh sales, so no opportunity reads as a loss", () => {
    const items = [finding("few", { traffic: visits(250) }), finding("warning", { kind: "warning" }), finding("many", { traffic: visits(950) }), finding("views", { traffic: views(600) })];
    for (const rate of [-0.2, 0]) {
      const valued = valueFindings(items, { ...RATES, perSession: rate, perThousandPageViews: rate * 100 });
      expect(keys(valued)).toEqual(["many", "views", "few", "warning"]);
      expect(valued.every((item) => item.revenue === undefined)).toBe(true);
    }
  });

  it("follows traffic for the unit whose rate is unknown", () => {
    const valued = valueFindings([finding("views", { traffic: views(9000) }), finding("visits", { traffic: visits(250) })], { ...RATES, perThousandPageViews: null });
    expect(valued.map((item) => [item.key, item.revenue?.perMonth])).toEqual([["visits", 10], ["views", undefined]]);
  });
});

describe("a landing page whose visits view few pages", () => {
  const page = (sessions: number) => finding("landing-page-depth", { traffic: FINDING_TRAFFIC["landing-page-depth"]({ sessions, pageViews: sessions, rate: 2, days: 28 })! });
  const list = (sessions: number, rates: RevenueRates | null) => valueFindings([finding("search", { traffic: visits(1000) }), page(sessions)], rates);

  it("is priced per 1,000 page views, listed by that money, and hidden under the floor", () => {
    // 10,000 visits: half of 10,000 missing page views over 30 of 28 days is 5,357, at $12.50 per 1,000.
    const busy = list(10_000, RATES);
    expect(busy.map((item) => [item.key, item.revenue?.perMonth])).toEqual([["landing-page-depth", 67], ["search", 40]]);
    expect(hiddenFindings({ items: busy, floorUsd: 25 }, [])).toEqual([]);
    expect(keys(hiddenFindings({ items: list(2_000, RATES), floorUsd: 25 }, []))).toEqual(["landing-page-depth"]);
  });

  it("has page views and no money without a revenue source, and is never hidden", () => {
    const unpriced = list(2_000, null);
    expect(unpriced[0]).toMatchObject({ key: "landing-page-depth", traffic: { unit: "pageViews", perMonth: 1071 } });
    expect(unpriced.every((item) => item.revenue === undefined)).toBe(true);
    expect(hiddenFindings({ items: unpriced, floorUsd: 25 }, [])).toEqual([]);
  });
});

describe("the smallest finding to show", () => {
  const items = [finding("forty", { traffic: visits(1000) }), finding("twenty-five", { traffic: visits(625) }), finding("ten", { traffic: visits(250) }),
    finding("unpriced", { kind: "warning" })];
  const hidden = (floorUsd: number | undefined, rates: RevenueRates | null = RATES, decisions: Parameters<typeof hiddenFindings>[1] = []) =>
    keys(hiddenFindings({ items: valueFindings(items, rates), floorUsd }, decisions));

  it("hides an estimate under it, and never one at it or a finding with no estimate", () => {
    expect(hidden(25)).toEqual(["ten"]);
    expect(hidden(1_000_000)).toEqual(["forty", "twenty-five", "ten"]);
    expect(hidden(0)).toEqual([]);
    expect(hidden(undefined)).toEqual([]);
  });

  it("hides nothing without a revenue source, or in a currency the floor is not in", () => {
    expect(hidden(25, null)).toEqual([]);
    expect(hidden(25, { ...RATES, currency: "EUR" })).toEqual([]);
  });

  it("leaves a marked finding listed and a dismissed one dismissed", () => {
    const decision = (key: string, status: "marked" | "dismissed") => ({ kind: "finding" as const, key, status, decidedAt: "2026-08-29T00:00:00Z", updatedAt: "2026-08-29T00:00:00Z" });
    expect(hidden(1_000_000, RATES, [decision("forty", "marked"), decision("ten", "dismissed")])).toEqual(["twenty-five"]);
  });
});
