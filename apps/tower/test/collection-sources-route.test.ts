// @vitest-environment node
// One workspace's collection switches: read with what the server allows, change
// one, refuse a stale page, a source the server does not allow and a body that
// is not a change, and tell the running schedule.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COLLECTION_SOURCES_PATH, readCollectionSources, type CollectionSources } from "@noticeos/contract/collection-sources";
import { customerCollectionPolicy } from "../../../scripts/customer-collection-policy.mjs";
import { CUSTOMER_SOURCES, customerSourceLimits, switchedOffSources } from "../../../scripts/customer-collection.mjs";
import { handleCollectionSources } from "../worker/collection-sources-route";
import { createTestStore, postgresUnavailable, type TestStore } from "./postgres-store";

const PERSON = "00000000-0000-4000-8000-0000000000aa";
const address = "https://tower.example.com" + COLLECTION_SOURCES_PATH;
const other = "0000000b-0000-4000-8000-00000000000b";

describe.skipIf(postgresUnavailable() !== null)("collection switches", () => {
  let pg: TestStore, workspace: string;
  beforeEach(async () => { pg = await createTestStore(); workspace = await pg.call.workspaceId(); });
  afterEach(() => pg.close());

  const policy = (settings: object) => JSON.stringify(customerSourceLimits(customerCollectionPolicy(settings)));
  const get = async (env = {}) => readCollectionSources(await (await handleCollectionSources(new Request(address), env, pg.call, PERSON)).json())!;
  const change = (body: unknown, env = {}) => handleCollectionSources(new Request(address, { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), env, pg.call, PERSON);
  const off = ({ sources }: CollectionSources) => sources.filter((source) => !source.on).map((source) => source.id);
  const saved = () => pg.call.read((tx) => tx.query<{ body: string; version: number; updated_by: string }>(
    `SELECT body::text AS body, version, updated_by FROM noticeos.config_documents WHERE workspace_id=$1 AND document_key='collection-sources'`, [tx.workspaceId]));

  it("before a choice, every source is on and only the server's settings limit it", async () => {
    const before = await get({ NOTICEOS_CUSTOMER_SOURCES: policy({ googleDaily: true, collectorProviders: ["clarity"],
      siteChecks: [{ workspaceId: workspace, asset: "example.com", origins: ["https://example.com"] },
        { workspaceId: other, asset: "example.org", origins: ["https://example.org"] }],
      sitePulls: [{ workspaceId: other, asset: "example.org", token: "fixture", urls: ["https://example.org/report"] }] }) });
    expect(before.version).toBe(0);
    expect(off(before)).toEqual([]);
    expect(before.sources.filter((source) => source.allowed).map((source) => source.id).sort()).toEqual(["clarity", "google", "site-checks"]);
    expect((await get()).sources.every((source) => source.allowed === null)).toBe(true);
    // Listed for the server, these run once for the workspace, with or without an approved site address.
    const listed = await get({ NOTICEOS_CUSTOMER_SOURCES: policy({ collectorProviders: ["mercury", "adsense", "tempo-mpp", "crux"] }) });
    expect(listed.sources.filter((source) => source.allowed).map((source) => source.id).sort()).toEqual(["adsense", "crux", "mercury", "tempo-mpp"]);
    expect(await saved()).toEqual([]);
  });

  it("saves one version for each change, and none for a press that repeats", async () => {
    expect(off(readCollectionSources(await (await change({ source: "google", on: false, expect: 0 })).json())!)).toEqual(["google"]);
    expect((await change({ source: "google", on: false, expect: 0 })).status).toBe(200);
    await change({ source: "clarity", on: false, expect: 1 });
    await change({ source: "google", on: true, expect: 2 });
    expect(await saved()).toEqual([{ body: '{"off":["clarity"]}', version: 3, updated_by: PERSON }]);
  });

  it("a page from before another change saves nothing", async () => {
    await change({ source: "google", on: false, expect: 0 });
    const stale = await change({ source: "clarity", on: false, expect: 0 });
    expect([stale.status, await stale.json()]).toEqual([409, { error: "collection_sources_changed" }]);
    expect(off(await get())).toEqual(["google"]);
  });

  it("never switches on a source that the server does not allow, and always switches one off", async () => {
    const env = { NOTICEOS_CUSTOMER_SOURCES: policy({}) };
    expect((await change({ source: "dataforseo", on: false, expect: 0 }, env)).status).toBe(200);
    const refused = await change({ source: "dataforseo", on: true, expect: 1 }, env);
    expect([refused.status, await refused.json()]).toEqual([409, { error: "source_not_allowed" }]);
    expect(off(await get(env))).toEqual(["dataforseo"]);
  });

  it("refuses anything but one known source", async () => {
    for (const body of [{}, { source: "unknown", on: true, expect: 0 }, { source: "google", on: "no", expect: 0 },
      { source: "google", on: false }, { source: "google", on: false, expect: 0, workspaceId: other }, { off: ["google"] }]) {
      expect((await change(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(await saved()).toEqual([]);
  });

  it("a change reaches the running schedule, and stays saved when the schedule does not answer", async () => {
    const schedule = vi.fn(async (_request: Request) => new Response(null));
    await change({ source: "google", on: false, expect: 0 }, { NOTICEOS_CUSTOMER_SCHEDULES: { fetch: schedule } });
    await change({ source: "google", on: true, expect: 1 }, { NOTICEOS_CUSTOMER_SCHEDULES: { fetch: schedule } });
    const [first, second] = schedule.mock.calls.map(([request]) => new URL(request.url));
    expect(first!.pathname).toBe("/" + workspace);
    expect(first!.searchParams.get("inputs")).not.toBe(second!.searchParams.get("inputs"));
    const lost = { fetch: async () => { throw new Error("gone"); } };
    expect((await change({ source: "google", on: false, expect: 2 }, { NOTICEOS_CUSTOMER_SCHEDULES: lost })).status).toBe(200);
    expect(off(await get())).toEqual(["google"]);
  });

  it("a saved choice nobody can read stops the plan instead of collecting everything", () => {
    expect(switchedOffSources({ off: ["google", "a-later-source"] })).toEqual(["google", "a-later-source"]);
    for (const body of [null, [], {}, { off: "google" }, { off: ["google", "google"] }, { off: [1] }, { off: [], on: [] }]) {
      expect(() => switchedOffSources(body), JSON.stringify(body)).toThrow("Invalid saved collection sources.");
    }
  });

  it("each scheduled source has one switch with a name and its jobs", () => {
    expect(new Set(CUSTOMER_SOURCES.map((source) => source.label)).size).toBe(CUSTOMER_SOURCES.length);
    expect(CUSTOMER_SOURCES.find((source) => source.id === "google")!.jobs).toContain("Traffic and search archives");
    for (const source of CUSTOMER_SOURCES) expect(source.jobs.length, source.id).toBeGreaterThan(0);
  });
});
