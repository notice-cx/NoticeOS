import { describe, expect, it } from "vitest";
import { apply, initial, measure, replay } from "../src/presenter/visit-state";

const visit = (...events: string[]) => replay(JSON.stringify(events)).reduce(apply, initial);

describe("public workspace decisions", () => {
  it("only counts evidence from the product's actual test period", () => {
    const state = visit("tn:hold", "week", "lb:test", "week", "tn:test", "week");
    expect(measure(state, "lb").observed).toHaveLength(2);
    expect(measure(state, "tn")).toMatchObject({ total: 1590, result: null });
    expect(measure(visit("tn:study", "month"), "tn")).toMatchObject({ finding: expect.any(String), total: 0 });
    expect(measure(visit("tn:hold", "month"), "tn")).toMatchObject({ finding: null, result: null });
    expect(initial.history).toEqual([]);
  });

  it("keeps distinct outcomes and records each result once after time advances", () => {
    const state = visit("tn:test", "lb:test", "wp:test", "month", "week");
    expect(measure(state, "tn")).toMatchObject({ total: 6240, result: "Goal missed" });
    expect(measure(state, "lb").result).toBe("Goal met");
    expect(measure(state, "wp").result).toBe("Decline");
    const recovered = apply(state, "wp:restore");
    expect(recovered.history).toHaveLength(7);
    expect(measure(recovered, "wp").action).toBe("restore");
    expect(recovered.history.some(e => e.product === "wp" && e.text.includes("87"))).toBe(true);
    expect(apply(recovered, "wp:restore")).toBe(recovered);
  });

  it("stops in-flight work, rejects stale changes and preserves Undo", () => {
    const paused = visit("checking", "tick", "pause", "tick", "tn:test", "fixed", "month");
    expect(paused).toMatchObject({ pin: "checking", progress: 1, plans: {}, day: 0 });
    const withdrawn = ["broken", "resume", "tick", "tick", "fixed"].reduce(apply, paused);
    expect(withdrawn.pin).toBe("broken");
    const fixed = ["resume", "tick", "tick", "fixed"].reduce(apply, paused);
    expect(fixed.pin).toBe("fixed");
    expect(apply(apply(fixed, "saved"), "broken").pin).toBe("broken");
  });

  it("discards malformed tab data", () => {
    for (const saved of [null, "{", "false", "[null]", '["tn:test","other:study"]']) expect(replay(saved)).toEqual([]);
  });
});
