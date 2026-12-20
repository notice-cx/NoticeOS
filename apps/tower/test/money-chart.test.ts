// @vitest-environment node
import { describe, expect, it } from "vitest";
import { chartSources, drawnSources, revenueChartSource, type SizedSource } from "@/lib/money-chart";

const source = (kind: SizedSource["kind"], id: string, size: number): SizedSource =>
  ({ kind, size, source: { id, name: id, tone: "text-asset-3" } });

describe("the sources a money chart draws", () => {
  it("draws every source as itself while each can have its own colour", () => {
    const sources = [source("revenue", "ads", 9), source("revenue", "licences", 3), source("cost", "hosting", 2)];
    const drawn = drawnSources(sources);
    expect([...drawn].map(([id, one]) => [id, one.id])).toEqual([["ads", "ads"], ["licences", "licences"], ["hosting", "hosting"]]);
  });

  it("folds the smallest of a kind together once the colours run out, so no colour stands for two", () => {
    const sources = [
      ...[40, 30, 20, 10].map((size, i) => source("revenue", `r${i}`, size)),
      ...[9, 8, 7, 6, 5].map((size, i) => source("cost", `c${i}`, size)),
    ];
    const drawn = drawnSources(sources);
    expect(["r0", "r1", "r2", "r3", "c0"].map((id) => drawn.get(id)!.id)).toEqual(["r0", "r1", "r2", "r3", "c0"]);
    expect(["c1", "c2", "c3", "c4"].map((id) => drawn.get(id)!.name)).toEqual(Array(4).fill("Other costs"));
    const tones = chartSources([...drawn.values()]).map((one) => one.tone);
    expect(new Set(tones).size).toBe(tones.length);
  });

  it("keeps a named provider's colour and moves the others around it", () => {
    const tones = chartSources([
      revenueChartSource("mediavine", "Mediavine"), revenueChartSource("stripe", "Stripe"),
      source("cost", "a", 1).source, source("cost", "b", 1).source,
    ]);
    expect(tones.find((one) => one.id === "mediavine")!.tone).toBe("text-financial-revenue");
    expect(new Set(tones.map((one) => one.tone)).size).toBe(4);
  });
});
