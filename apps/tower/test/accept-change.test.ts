// @vitest-environment node
import type { WorkspaceStore } from "@noticeos/postgres";
import { beforeEach, describe, expect, it } from "vitest";
import { handleFlagRequest } from "../worker/flag-route";
import { readAlert, storeAlert } from "./alert-rows";
import { type TestStore, createTestStore } from "./postgres-store";
import { addSites } from "./sites";

// "This was intended" over PATCH /api/flags/:id, against a real Postgres copy.
// What later checks make of an acceptance is in the ingest Worker's
// `accepted-changes.test.ts`.

const ASSET = "meadow.example";
const FIRED = "2026-07-29T04:00:00.000Z";
const NOW = "2026-07-29T22:00:00.000Z";

let store: WorkspaceStore;

beforeEach(async () => {
  const testDb: TestStore = await createTestStore();
  await addSites(testDb, [{ id: ASSET, domain: null, displayName: "Meadow Board", status: "live", senseOnly: 0, createdAt: NOW }]);
  store = testDb.call;
});

const alert = (ruleId: string, inputs: Record<string, unknown>, metric = "check"): Promise<number> =>
  storeAlert(store, { asset: ASSET, firedAt: FIRED, severity: "warn", kind: "anomaly", metric, message: "changed", ruleId, ruleInputs: JSON.stringify(inputs) });

/** The check reads the site again and appends what it found to the open alert. */
const reading = (id: number, inputs: Record<string, unknown>) => store.write((tx) => tx.execute(
  `INSERT INTO noticeos.flag_evidence (workspace_id, flag_id, observed_at, severity, message, rule_inputs)
   SELECT workspace_id, flag_id, '2026-07-29T12:00:00Z', severity, message, $2::jsonb FROM noticeos.flags WHERE flag_number = $1`,
  [id, JSON.stringify(inputs)],
));

async function send(id: number, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const url = new URL(`https://tower.local/api/flags/${id}`);
  const request = new Request(url, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const response = await handleFlagRequest(request, url, store, id, NOW);
  return { status: response.status, json: await response.json() as Record<string, unknown> };
}

const resolvedAt = async (id: number) => (await readAlert(store, id))!.resolved_at;
const audits = async () => (await store.read((tx) => tx.query<{ event: string; subject: string }>(
  "SELECT event, subject::text AS subject FROM noticeos.workspace_mutation_audit ORDER BY mutation_id")))
  .map((row) => ({ event: row.event, subject: JSON.parse(row.subject) as unknown }));

describe("accepting a change", () => {
  it("closes the alert and marks its record as an acceptance, which a Resolve does not", async () => {
    const [accepted, resolved] = [await alert("hygiene-html-depth", { words: 730 }), await alert("hygiene-sitemap", { reason: "count-collapse", urls: 160 })];
    expect(await send(accepted, { action: "accept", shown: "home-words 730" }))
      .toEqual({ status: 200, json: { ok: true, id: accepted, asset: ASSET, action: "accept", changedAt: NOW, closed: [accepted] } });
    expect((await send(resolved, { action: "resolve" })).status).toBe(200);
    expect(await resolvedAt(accepted)).toBe(NOW);
    expect(await audits()).toEqual([
      { event: "flag.resolve", subject: { flagNumber: accepted, changedCount: 1, accepted: true } },
      { event: "flag.resolve", subject: { flagNumber: resolved, changedCount: 1 } },
    ]);
  });

  it("refuses a value the alert no longer shows, and takes the one it shows now", async () => {
    const id = await alert("hygiene-sitemap", { reason: "count-collapse", urls: 160 });
    await reading(id, { reason: "count-collapse", urls: 3 });
    expect(await send(id, { action: "accept", shown: "sitemap-size 160" })).toEqual({ status: 409, json: { error: "alert_changed" } });
    expect(await resolvedAt(id)).toBeNull();
    expect(await audits()).toEqual([]);
    expect((await send(id, { action: "accept", shown: "sitemap-size 3" })).status).toBe(200);
  });

  it("refuses when the alert turned into a fault nobody can accept", async () => {
    const id = await alert("hygiene-sitemap", { reason: "count-collapse", urls: 160 });
    await reading(id, { reason: "unreachable", http_status: 500 });
    expect(await send(id, { action: "accept", shown: "sitemap-size 160" })).toEqual({ status: 409, json: { error: "alert_changed" } });
    expect(await resolvedAt(id)).toBeNull();
  });

  it("compares a header alert by its headers, in any order", async () => {
    const id = await alert("hygiene-security-headers", { missing_headers: ["strict-transport-security", "content-security-policy"] });
    expect((await send(id, { action: "accept", shown: "security-headers content-security-policy" })).status).toBe(409);
    expect((await send(id, { action: "accept", shown: "security-headers content-security-policy strict-transport-security" })).status).toBe(200);
  });

  it("refuses a press that names no value, and one on an alert that is not open", async () => {
    const id = await alert("hygiene-html-depth", { words: 730 });
    for (const shown of [undefined, "", 730]) {
      expect(await send(id, { action: "accept", shown })).toEqual({ status: 422, json: { error: "invalid_shown_change" } });
    }
    await send(id, { action: "accept", shown: "home-words 730" });
    expect(await send(id, { action: "accept", shown: "home-words 730" })).toEqual({ status: 409, json: { error: "flag_not_open" } });
    expect((await send(9999, { action: "accept", shown: "home-words 730" })).status).toBe(409);
  });
});

describe("the two alerts of a page hidden from search", () => {
  const url = (path: string) => `https://${ASSET}${path}`;
  const page = (path: string, inputs: Record<string, unknown> = { failures: ["noindex"], expected_by: "earlier-check" }) =>
    alert("hygiene-page-structure", inputs, path);
  const crawlers = (...paths: string[]) => alert("hygiene-page-directives", { blocked_urls: paths.map(url) }, "robots-ai-access");

  it("closes both from the page's alert, and from the crawler alert", async () => {
    for (const from of ["page", "crawlers"] as const) {
      const ids = { page: await page("/guide"), crawlers: await crawlers("/guide") };
      const shown = from === "page" ? "page-hidden" : `crawler-directives ${url("/guide")}`;
      const { json } = await send(ids[from], { action: "accept", shown });
      expect((json.closed as number[]).sort()).toEqual([ids.page, ids.crawlers].sort());
      expect([await resolvedAt(ids.page), await resolvedAt(ids.crawlers)]).toEqual([NOW, NOW]);
    }
  });

  it("closes the page alerts that a snooze hides, so none comes back on its date", async () => {
    const [snoozed, directives] = [await page("/guide"), await crawlers("/guide")];
    await send(snoozed, { action: "snooze", until: "2026-08-02T00:00:00.000Z" });
    await send(directives, { action: "accept", shown: `crawler-directives ${url("/guide")}` });
    expect(await resolvedAt(snoozed)).toBe(NOW);
  });

  it("keeps the crawler alert while a page it names has only been resolved", async () => {
    const [guide, tour, directives] = [await page("/guide"), await page("/tour"), await crawlers("/guide", "/tour")];
    await send(tour, { action: "resolve" });
    await send(guide, { action: "accept", shown: "page-hidden" });
    expect(await resolvedAt(directives)).toBeNull();
  });

  it("leaves other pages and other faults alone", async () => {
    const other = await page("/other");
    const listed = await page("/listed", { failures: ["noindex"], expected_by: "sitemap" });
    const broken = await page("/broken", { failures: ["http-404"], expected_by: "earlier-check" });
    const directives = await crawlers("/guide", "/listed", "/broken");
    const { json } = await send(directives, { action: "accept", shown: ["crawler-directives", ...["/guide", "/listed", "/broken"].map(url).sort()].join(" ") });
    expect(json.closed).toEqual([directives]);
    expect(await Promise.all([other, listed, broken].map(resolvedAt))).toEqual([null, null, null]);
  });
});
