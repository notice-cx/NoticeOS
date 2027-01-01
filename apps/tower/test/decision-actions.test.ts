// @vitest-environment node
import { botCorrections, botMarkNote } from "@noticeos/contract/bot-corrections";
import { settleBotBurstAlerts } from "@noticeos/postgres/bot-burst-alerts";
import { beforeEach, describe, expect, it } from "vitest";
import {
  DECISION_STATUSES,
  clearDecision,
  isDecisionStatus,
  loadDecisions,
  recordDecision,
} from "../worker/decision-actions";
import { handleDecisionsRequest } from "../worker/decision-route";
import { readAlerts } from "./alert-rows";
import { type TestStore, createTestStore } from "./postgres-store";
import { writeInsightSnapshots } from "./provider-reports";
import { addSites } from "./sites";

const T1 = "2026-07-30T09:00:00.000Z";
const T2 = "2026-07-30T11:30:00.000Z";
const URL_ORIGIN = new URL("https://tower.local/api/assets/meadow.example/decisions");

let testDb: TestStore;

beforeEach(async () => {
  testDb = await createTestStore();
  // A test that writes a disposition has a copy of its own (test/sites.ts).
  await addSites(testDb, [{ id: "meadow.example", domain: null, displayName: "Meadow Board", status: "live", senseOnly: 0, createdAt: T1 }]);
});

/** This test's store, as a Worker call gets one. */
const store = () => testDb.call;

/** How many dispositions the store holds. */
async function stored(): Promise<number> {
  const [row] = await (await store()).read((tx) =>
    tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM noticeos.item_dispositions`),
  );
  return row?.n ?? 0;
}

/** A same-origin browser write, as the Tower's own fetch produces it. */
function post(body: unknown, init: RequestInit = {}): Request {
  return new Request(URL_ORIGIN, {
    method: "POST",
    headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" },
    body: JSON.stringify(body),
    ...init,
  });
}

async function handle(request: Request, asset = "meadow.example", now = T1) {
  return handleDecisionsRequest(request, URL_ORIGIN, await store(), asset, now);
}

describe("decision records", () => {
  it("records one decision and repeats it idempotently", async () => {
    const first = await recordDecision(
      await store(),
      "meadow.example",
      { kind: "finding", key: "gsc-decline-1", status: "marked" },
      T1,
    );
    expect(first).toEqual({
      kind: "finding",
      key: "gsc-decline-1",
      status: "marked",
      decidedAt: T1,
      updatedAt: T1,
    });

    // The same decision at a later clock is not a new event.
    expect(
      await recordDecision(
        await store(),
        "meadow.example",
        { kind: "finding", key: "gsc-decline-1", status: "marked" },
        T2,
      ),
    ).toMatchObject({ decidedAt: T1, updatedAt: T1 });

    expect(await stored()).toBe(1);
  });

  it("keeps the first decision time when the status changes", async () => {
    await recordDecision(
      await store(),
      "meadow.example",
      { kind: "finding", key: "gsc-decline-1", status: "marked" },
      T1,
    );
    expect(
      await recordDecision(
        await store(),
        "meadow.example",
        { kind: "finding", key: "gsc-decline-1", status: "dismissed" },
        T2,
      ),
    ).toEqual({
      kind: "finding",
      key: "gsc-decline-1",
      status: "dismissed",
      decidedAt: T1,
      updatedAt: T2,
    });
  });

  it("moves the change time when only the note changes, and not when a note repeats", async () => {
    await recordDecision(await store(), "meadow.example", { kind: "query", key: "q", status: "marked", note: "later" }, T1);
    expect(
      await recordDecision(await store(), "meadow.example", { kind: "query", key: "q", status: "marked", note: "later" }, T2),
    ).toMatchObject({ updatedAt: T1 });
    expect(
      await recordDecision(await store(), "meadow.example", { kind: "query", key: "q", status: "marked", note: null }, T2),
    ).toMatchObject({ decidedAt: T1, updatedAt: T2,
    });
  });

  it("separates the two kinds under one key", async () => {
    await recordDecision(
      await store(),
      "meadow.example",
      { kind: "query", key: "shared", status: "marked" },
      T1,
    );
    await recordDecision(
      await store(),
      "meadow.example",
      { kind: "finding", key: "shared", status: "marked" },
      T1,
    );
    expect(await loadDecisions(await store(), "meadow.example")).toHaveLength(2);
  });

  it("clears a decision, and clearing an untouched item is not an error", async () => {
    await recordDecision(
      await store(),
      "meadow.example",
      { kind: "finding", key: "gsc-decline-1", status: "dismissed" },
      T1,
    );
    expect(
      await clearDecision(await store(), "meadow.example", "finding", "gsc-decline-1", T2),
    ).toEqual({ removed: true });
    expect(
      await clearDecision(await store(), "meadow.example", "finding", "gsc-decline-1", T2),
    ).toEqual({ removed: false });
    expect(await loadDecisions(await store(), "meadow.example")).toEqual([]);
  });

  // Whether a row was handed off is answered by the task somebody filed, never
  // by the operator's self-report.
  describe("the handed_off self-report", () => {
    it("is not a status the store will accept from the Tower", () => {
      // The route's own validator, which turns this into a 422 rather than a
      // 500 from the store's CHECK.
      expect(isDecisionStatus("handed_off")).toBe(false);
      expect(DECISION_STATUSES).toEqual(["marked", "dismissed"]);
    });

    it("is not a value the table will hold at all", async () => {
      // The CHECK closes the door, so even a hand-written INSERT cannot recreate one.
      await expect(
        (await store()).write((tx) =>
          tx.execute(
            `INSERT INTO noticeos.item_dispositions (workspace_id, asset_id, kind, item_key, status, decided_at, updated_at)
             VALUES ($1, 'meadow.example', 'query', 'weekly meal plan', 'handed_off', $2::timestamptz, $2::timestamptz)`,
            [tx.workspaceId, T1],
          ),
        ),
      ).rejects.toThrow(/check constraint/);
      expect(await stored()).toBe(0);
    });
  });
});

describe("POST/DELETE /api/assets/:id/decisions", () => {
  it("refuses to write the retired handed_off self-report", async () => {
    const res = await handle(
      post({ kind: "query", key: "weekly meal plan", status: "handed_off" }),
    );
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({
      error: "invalid_decision",
      field: "status",
    });
    expect(await stored()).toBe(0);
  });

  it("records a decision and returns the stored row", async () => {
    const res = await handle(
      post({ kind: "finding", key: "gsc-decline-1", status: "marked" }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      asset: "meadow.example",
      kind: "finding",
      key: "gsc-decline-1",
      status: "marked",
      decidedAt: T1,
      updatedAt: T1,
    });
  });

  it("restores a finding through DELETE", async () => {
    await handle(post({ kind: "finding", key: "gsc-decline-1", status: "dismissed" }));
    const res = await handle(
      post({ kind: "finding", key: "gsc-decline-1" }, { method: "DELETE" }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, removed: true });
    expect(await loadDecisions(await store(), "meadow.example")).toEqual([]);
  });

  it("refuses a cross-origin write", async () => {
    const res = await handle(
      new Request(URL_ORIGIN, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://elsewhere.example",
          "sec-fetch-site": "cross-site",
        },
        body: JSON.stringify({ kind: "finding", key: "q", status: "marked" }),
      }),
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "forbidden" });
  });

  it("refuses a body that is not declared JSON", async () => {
    const res = await handle(
      new Request(URL_ORIGIN, { method: "POST", body: "kind=query" }),
    );
    expect(res.status).toBe(415);
  });

  it("refuses a malformed body", async () => {
    const res = await handle(
      new Request(URL_ORIGIN, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{",
      }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "bad_request" });
  });

  it("names the field that failed validation", async () => {
    const cases: Array<[unknown, string]> = [
      [{ kind: "note", key: "q", status: "marked" }, "kind"],
      [{ kind: "finding", key: "   ", status: "marked" }, "key"],
      [{ kind: "finding", key: "x".repeat(513), status: "marked" }, "key"],
      [{ kind: "finding", key: "q", status: "open" }, "status"],
      [{ kind: "finding", key: "q", status: "marked", note: 7 }, "note"],
    ];
    for (const [body, field] of cases) {
      const res = await handle(post(body));
      expect(res.status).toBe(422);
      expect(await res.json()).toEqual({ error: "invalid_decision", field });
    }
    expect(await loadDecisions(await store(), "meadow.example")).toEqual([]);
  });

  it("rejects an unknown asset instead of failing the foreign key", async () => {
    const res = await handle(
      post({ kind: "finding", key: "q", status: "marked" }),
      "not-a-property",
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: "asset_not_found",
      id: "not-a-property",
    });
  });

  it("refuses a method that is neither POST nor DELETE", async () => {
    const res = await handle(new Request(URL_ORIGIN, { method: "GET" }));
    expect(res.status).toBe(405);
  });
});

describe("a correction in Bot Detector", () => {
  const BOT = "bot-detector:device:chrome:macintosh:1366x1366:en-us";
  const day = (index: number) => new Date(Date.parse("2026-07-10T00:00:00Z") + index * 86_400_000).toISOString().slice(0, 10);

  /** Twenty days with 200 visits, and 160 more by a bot on the last. */
  async function publishBurst() {
    const dates = Array.from({ length: 20 }, (_, index) => day(index));
    const last = day(19);
    const days = dates.map((date) => ({
      date, basis: "devices", visits: date === last ? 360 : 200, bots: date === last ? 160 : 0, unclear: 0, people: 200, notChecked: 0, provisional: false, truncated: false,
    }));
    const group = {
      id: BOT.slice("bot-detector:".length), kind: "device", name: "Chrome on a Mac", verdict: "bot", certainty: "high", leaning: null, why: "Nobody read.",
      visits: 160, firstSeen: last, lastSeen: last, days: [{ date: last, visits: 160, unclear: 0, engaged: 0, version: 145, spread: null }], pages: { basis: "unknown", per100: null, text: "", sections: [], examples: [] },
    };
    const botDetector = { version: 1, state: "ready", detail: "", window: { start: day(0), end: last }, days, groups: [group], crowds: [], notes: [], missing: [], direct: null };
    await writeInsightSnapshots(await store(), [{ id: "insight:one", asset: "meadow.example", generated_at: "2026-07-30T06:00:00.000Z", payload: JSON.stringify({ botDetector }) }]);
    await (await store()).write((tx) => settleBotBurstAlerts(tx, "meadow.example", "2026-07-30T06:00:00.000Z", true));
  }
  const open = async () => (await readAlerts(await store())).map((alert) => alert.resolved_at === null);

  it("closes the alert in the same step, and Undo opens it again", async () => {
    await publishBurst();
    expect(await open()).toEqual([true]);
    expect((await handle(post({ kind: "finding", key: BOT, status: "dismissed" }))).status).toBe(200);
    expect(await open()).toEqual([false]);
    const undo = post({ kind: "finding", key: BOT }, { method: "DELETE" });
    expect((await handle(undo, "meadow.example", T2)).status).toBe(200);
    expect(await open()).toEqual([true]);
  });

  it("keeps what the group looked like, as the Worker sees it and not as the browser says", async () => {
    await publishBurst();
    const mark = { from: day(19), to: day(19), busiest: 160, engaged: 0, version: 145, spread: null };
    const sent = await handle(post({ kind: "finding", key: BOT, status: "dismissed", note: "seen as {}" }));
    expect(await sent.json()).toMatchObject({ note: botMarkNote(mark) });
    await handle(post({ kind: "finding", key: "bot-detector:gone", status: "dismissed" }));
    await handle(post({ kind: "finding", key: "gsc-decline-1", status: "dismissed", note: "my own words" }));
    const decisions = await loadDecisions(await store(), "meadow.example");
    expect(botCorrections(decisions).map(({ id, mark: kept }) => [id, kept])).toEqual(expect.arrayContaining([
      [BOT.slice("bot-detector:".length), mark], ["gone", null],
    ]));
    expect(decisions.find((decision) => decision.key === "gsc-decline-1")).not.toHaveProperty("note");
  });

  it("leaves the alert alone for every other decision", async () => {
    await publishBurst();
    await handle(post({ kind: "finding", key: "gsc-decline-1", status: "dismissed" }));
    expect(await open()).toEqual([true]);
  });
});
