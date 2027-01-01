import { toast } from "sonner";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useFindingDecisions, type FindingDecision } from "@/hooks/useFindingDecisions";
import type { AssetDecision } from "@shared/asset-detail";
import { act, renderHook } from "./render";

const KEY = "item-openers";
const row = (status: FindingDecision, updatedAt = "2026-07-05T14:00:00.000Z"): AssetDecision =>
  ({ kind: "finding", key: KEY, status, decidedAt: updatedAt, updatedAt });

/** The hook over a server whose writes end when the test says so. */
function open(recorded: AssetDecision[] = []) {
  const writes: { status: FindingDecision | null; end: (saved: boolean) => Promise<void> }[] = [];
  const onDecide = (_key: string, status: FindingDecision | null) => new Promise<void>((resolve, reject) => {
    writes.push({ status, end: (saved) => act(async () => { if (saved) resolve(); else reject(new Error("not saved")); }) });
  });
  const view = renderHook(({ rows }) => useFindingDecisions(rows, onDecide), { initialProps: { rows: recorded } });
  return {
    writes,
    shown: () => view.result.current.decisionOf(KEY),
    /** When the store wrote what is shown, if that is the store's own row. */
    storedAt: () => (view.result.current.current.find(({ key }) => key === KEY) as Partial<AssetDecision> | undefined)?.updatedAt,
    press: (status: FindingDecision | null) => { void view.result.current.decide(KEY, status); },
    /** Save a decision that this browser kept from before. */
    adopt: (status: FindingDecision) => act(async () => { void view.result.current.adopt([[KEY, status]]); }),
    decide: (status: FindingDecision | null) => act(async () => { void view.result.current.decide(KEY, status); }),
    /** The next read of the page. */
    read: (rows: AssetDecision[]) => { view.rerender({ rows }); },
  };
}

afterEach(() => { toast.dismiss(); vi.restoreAllMocks(); });

describe("a decision of this session", () => {
  it("shows at once, and until the page reads it back", async () => {
    const page = open();
    await page.decide("marked");
    expect([page.shown(), page.storedAt()]).toEqual(["marked", undefined]);
    await page.writes[0]!.end(true);
    // A read that began before the write has no row yet.
    page.read([]);
    expect(page.shown()).toBe("marked");
    page.read([row("marked")]);
    expect([page.shown(), page.storedAt()]).toEqual(["marked", row("marked").updatedAt]);
  });

  it("is sent with the press itself when no other write about it is on the way", async () => {
    const page = open();
    act(() => { page.press("marked"); });
    expect(page.writes.map(({ status }) => status)).toEqual(["marked"]);
    await page.writes[0]!.end(true);
    act(() => { page.press(null); });
    expect(page.writes.map(({ status }) => status)).toEqual(["marked", null]);
  });

  it("gives way to what another tab decides once the page has read it back", async () => {
    const page = open();
    await page.decide("marked");
    await page.writes[0]!.end(true);
    page.read([row("marked")]);
    page.read([]);
    expect(page.shown()).toBeNull();
    page.read([row("dismissed", "2026-07-05T15:00:00.000Z")]);
    expect(page.shown()).toBe("dismissed");
  });

  it("holds while its write is on the way, whatever the page reads", async () => {
    const page = open([row("marked")]);
    await page.decide(null);
    page.read([row("marked", "2026-07-05T14:30:00.000Z")]);
    expect(page.shown()).toBeNull();
    await page.writes[0]!.end(true);
    expect(page.shown()).toBeNull();
    page.read([]);
    expect(page.shown()).toBeNull();
  });
});

describe("a write that fails", () => {
  it("does not bring back a decision that another tab took back", async () => {
    const page = open();
    await page.decide("marked");
    await page.writes[0]!.end(true);
    page.read([row("marked")]);
    page.read([]);
    await page.decide("dismissed");
    await page.writes[1]!.end(false);
    expect(page.shown()).toBeNull();
  });

  it("goes back to a decision kept by this browser that was just saved, until the page has read it back", async () => {
    const page = open();
    await page.adopt("marked");
    await page.writes[0]!.end(true);
    expect(page.shown()).toBe("marked");
    await page.decide(null);
    await page.writes[1]!.end(false);
    expect(page.shown()).toBe("marked");
    page.read([row("marked")]);
    page.read([]);
    await page.decide("dismissed");
    await page.writes[2]!.end(false);
    expect(page.shown()).toBeNull();
  });
});

describe("an Undo while the decision is still being saved", () => {
  it("is sent after the decision, so the store ends without it", async () => {
    const page = open();
    await page.decide("marked");
    await page.decide(null);
    expect(page.shown()).toBeNull();
    expect(page.writes.map(({ status }) => status)).toEqual(["marked"]);
    await page.writes[0]!.end(true);
    expect(page.writes.map(({ status }) => status)).toEqual(["marked", null]);
    expect(page.shown()).toBeNull();
    await page.writes[1]!.end(true);
    expect(page.shown()).toBeNull();
  });

  it("shows the decision again when only the Undo fails", async () => {
    const page = open();
    await page.decide("marked");
    await page.decide(null);
    await page.writes[0]!.end(true);
    await page.writes[1]!.end(false);
    expect(page.shown()).toBe("marked");
  });

  it("leaves what the store had when both fail", async () => {
    const page = open([row("dismissed")]);
    await page.decide("marked");
    await page.decide(null);
    await page.writes[0]!.end(false);
    expect(page.shown()).toBeNull();
    await page.writes[1]!.end(false);
    expect(page.shown()).toBe("dismissed");
  });

  it("is still sent when the decision fails", async () => {
    const page = open([row("dismissed")]);
    await page.decide("marked");
    await page.decide(null);
    await page.writes[0]!.end(false);
    await page.writes[1]!.end(true);
    expect(page.shown()).toBeNull();
    page.read([]);
    expect(page.shown()).toBeNull();
  });
});
