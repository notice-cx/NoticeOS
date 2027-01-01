// @vitest-environment node
import { botCorrections, botMarkNote } from "@noticeos/contract/bot-corrections";
import { settleBotBurstAlerts } from "@noticeos/postgres/bot-burst-alerts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  const ASSET = "meadow.example";
  const day = (index: number) => new Date(Date.parse("2026-07-10T00:00:00Z") + index * 86_400_000).toISOString().slice(0, 10);
  interface Visits { index: number; visits: number; engaged?: number }

  /** Days with 200 visits, and more by the odd device on some of them. */
  function botReport(seen: Visits[], over: Record<string, unknown> = {}, top: Record<string, unknown> = {}) {
    const last = Math.max(19, ...seen.map((entry) => entry.index));
    const isBot = over.verdict !== "unclear";
    const days = Array.from({ length: last + 1 }, (_, index) => {
      const visits = seen.find((entry) => entry.index === index)?.visits ?? 0;
      return { date: day(index), basis: "devices", visits: 200 + visits, bots: isBot ? visits : 0, unclear: isBot ? 0 : visits, people: 200, notChecked: 0, provisional: false, truncated: false };
    });
    const own = seen.map(({ index, visits, engaged = 0 }) => ({ date: day(index), visits, unclear: 0, engaged, version: 145, spread: null }));
    const group = {
      id: BOT.slice("bot-detector:".length), kind: "device", name: "Chrome on a Mac", verdict: "bot", certainty: "high", leaning: null, why: "Nobody read.",
      visits: seen.reduce((total, entry) => total + entry.visits, 0), firstSeen: own[0]?.date, lastSeen: own.at(-1)?.date, days: own,
      pages: { basis: "unknown", per100: null, text: "", sections: [], examples: [] },
      evidence: [{ sign: "square-screen", weight: "strong", text: "Its screen is exactly square.", detail: null, reports: [], concluded: false }], ...over,
    };
    return { version: 1, state: "ready", detail: "", window: { start: day(0), end: day(last) }, days, groups: seen.length > 0 ? [group] : [], crowds: [], notes: [], missing: [], direct: null, ...top };
  }
  const at = (minute: number) => new Date(Date.parse("2026-07-30T06:00:00.000Z") + minute * 60_000).toISOString();
  const publish = async (id: string, minute: number, botDetector: unknown, asset = ASSET) =>
    writeInsightSnapshots(await store(), [{ id, asset, generated_at: at(minute), payload: JSON.stringify({ botDetector }) }]);
  /** What the service that stores a new report does next. */
  const settle = async (minute: number) => (await store()).write((tx) => settleBotBurstAlerts(tx, ASSET, at(minute), true));
  /** Twenty days, and 160 visits by a bot on the last. */
  const BURST: Visits[] = [{ index: 19, visits: 160 }];
  async function publishBurst() {
    await publish("insight:one", 0, botReport(BURST));
    await settle(0);
  }
  const answer = async (status: string, { key = BOT, report = "insight:one" as string | null, ...more }: Record<string, unknown> = {}) => {
    const response = await handle(post({ kind: "finding", key, status, report, ...more }));
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const undo = async () => (await handle(post({ kind: "finding", key: BOT }, { method: "DELETE" }), ASSET, T2)).status;
  const open = async () => (await readAlerts(await store())).map((alert) => alert.resolved_at === null);
  const marks = async () => botCorrections(await loadDecisions(await store(), ASSET)).map(({ id, verdict, mark }) => [id, verdict, mark]);
  const MARK = { from: day(19), to: day(19), busiest: 160, engaged: 0, version: 145, spread: null, shown: [160] };

  afterEach(() => vi.restoreAllMocks());

  it("closes the alert, and Undo opens it again", async () => {
    await publishBurst();
    expect(await open()).toEqual([true]);
    expect((await answer("dismissed")).status).toBe(200);
    expect(await open()).toEqual([false]);
    expect(await undo()).toBe(200);
    expect(await open()).toEqual([true]);
  });

  it("keeps what the group looked like, as the Worker sees it and not as the browser says", async () => {
    await publishBurst();
    expect((await answer("dismissed", { note: "seen as {}" })).body).toMatchObject({ note: botMarkNote(MARK) });
    await handle(post({ kind: "finding", key: "gsc-decline-1", status: "dismissed", note: "my own words" }));
    const decisions = await loadDecisions(await store(), ASSET);
    expect(botCorrections(decisions).map(({ mark }) => mark)).toEqual([MARK]);
    expect(decisions.find((decision) => decision.key === "gsc-decline-1")).not.toHaveProperty("note");
  });

  it("keeps which visits a row without a device showed, and not what the browser says about them", async () => {
    const campaign = { id: "campaign:news.example.net", kind: "campaign", name: "Visits from news.example.net that read nothing", verdict: "unclear", certainty: null, leaning: null };
    await publish("insight:one", 0, botReport([{ index: 15, visits: 120 }, { index: 19, visits: 160 }], campaign));
    const key = `bot-detector:${campaign.id}`;
    const { status, body } = await answer("marked", { key, shown: "zz,zz,zz,zz,zz", note: botMarkNote({ ...MARK, shown: [9999] }) });
    expect(status).toBe(200);
    const shown = [120, 0, 0, 0, 160];
    expect(botCorrections([body as never])[0]?.mark?.shown).toEqual(shown);
    expect(await marks()).toEqual([[campaign.id, "bot", { from: day(15), to: day(19), busiest: 160, engaged: 0, version: 145, spread: null, shown }]]);
  });

  it("keeps the report that the person saw, when the newest one still shows the same", async () => {
    await publishBurst();
    await publish("insight:two", 5, botReport([...BURST, { index: 20, visits: 170 }]));
    expect((await answer("marked")).status).toBe(200);
    expect(await marks()).toEqual([[BOT.slice("bot-detector:".length), "bot", MARK]]);
  });

  it("stores nothing when the newest report shows something else, and says why", async () => {
    await publishBurst();
    const refused = async (reason: string, more: Record<string, unknown> = {}) => {
      const { status, body } = await answer("marked", more);
      expect([status, body.error, body.reason]).toEqual([409, "bot_answer_outdated", reason]);
      expect(body.message).toMatch(reason === "check-failed" ? /The newest check for bots failed, .* Answer again after the next check\.$/ : /^Your answer was not saved\. .*Reload the page/);
      expect(await stored()).toBe(0);
    };
    // Readers came on the same device while the page was open.
    await publish("insight:two", 5, botReport([...BURST, { index: 20, visits: 900, engaged: 700 }], { verdict: "unclear", certainty: null }));
    await refused("changed");
    await publish("insight:three", 6, botReport([]));
    await refused("gone");
    // Nobody knows whether these visits are gone when they could not be read.
    await publish("insight:four", 7, { ...botReport([]), state: "failed", window: null, days: [] });
    await refused("check-failed");
    await publish("insight:five", 8, undefined);
    await refused("check-failed");
    await refused("report-not-found", { report: "insight:none" });
    // A report of another site is none of this one.
    await addSites(testDb, [{ id: "brook.example", domain: null, displayName: "Brook", status: "live", senseOnly: 0, createdAt: T1 }]);
    await publish("insight:brook", 9, botReport(BURST), "brook.example");
    await refused("report-not-found", { report: "insight:brook" });
  });

  it("refuses an id that the report never had, and an answer that does not name its report", async () => {
    await publishBurst();
    for (const key of ["bot-detector:anything at all", "bot-detector:"]) {
      expect(await answer("marked", { key })).toEqual({ status: 422, body: { error: "invalid_decision", field: "key" } });
    }
    for (const report of [undefined, null, "", "  ", 7, "x".repeat(600), "insight:one\0"]) {
      expect((await handle(post({ kind: "finding", key: BOT, status: "marked", report }))).status).toBe(422);
    }
    expect(await (await handle(post({ kind: "finding", key: BOT, status: "marked" }))).json()).toEqual({ error: "invalid_decision", field: "report" });
    expect(await stored()).toBe(0);
    // Any other decision needs no report.
    expect((await handle(post({ kind: "finding", key: "gsc-decline-1", status: "marked" }))).status).toBe(200);
  });

  it("takes an answer back whatever the newest report shows", async () => {
    await publishBurst();
    await answer("dismissed");
    await publish("insight:two", 5, botReport([]));
    expect(await undo()).toBe(200);
    expect(await stored()).toBe(0);
  });

  it("keeps an answer and an Undo when the alerts fail, and the next report settles them", async () => {
    await publishBurst();
    const faults = vi.spyOn(console, "error").mockImplementation(() => {});
    // Its groups can be read, and its days cannot.
    await publish("insight:broken", 5, botReport(BURST, {}, { days: [null] }));
    expect((await answer("dismissed", { report: "insight:broken" })).status).toBe(200);
    expect([await stored(), await open()]).toEqual([1, [true]]);
    expect(faults.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([{ event: "bot_alerts_failed", asset: ASSET, error: "TypeError" }]);
    await publish("insight:good", 10, botReport(BURST));
    await settle(10);
    expect(await open()).toEqual([false]);

    await publish("insight:broken-again", 15, botReport(BURST, {}, { days: [null] }));
    expect(await undo()).toBe(200);
    expect([await stored(), await open()]).toEqual([0, [false]]);
    await publish("insight:good-again", 20, botReport(BURST));
    await settle(20);
    expect(await open()).toEqual([true]);
  });

  it("leaves the alerts alone when Bot Detector failed in the newest report", async () => {
    await publishBurst();
    await publish("insight:failed", 5, { ...botReport([]), state: "failed", window: null, days: [] });
    await settle(5);
    expect(await open()).toEqual([true]);
  });

  it("leaves the alert alone for every other decision", async () => {
    await publishBurst();
    await handle(post({ kind: "finding", key: "gsc-decline-1", status: "dismissed" }));
    expect(await open()).toEqual([true]);
  });
});
