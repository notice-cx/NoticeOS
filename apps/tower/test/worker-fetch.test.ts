// @vitest-environment node
import { BING_AI_EXPORT_BODY_MAX } from '@noticeos/contract/bing-ai-export-files';
import { readSite, readSites } from "../worker/asset-registry";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { type TowerEnv } from "../worker/index";
import { CONFIG_STORE_NOT_READY_REASON } from "../worker/config-route";
import { STORED_READ_PATHS } from "../worker/stored-read-route";
import { ALERT_HISTORY_PAGE } from "../shared/alert-history";
import { READ_ONLY_DEPLOYMENT } from "../shared/tasks";
import { READ_ONLY_TASKS_REFUSAL } from "../worker/tasks-route";
import { readAlert, storeAlert } from "./alert-rows";
import { createTestStore, type TestStore, postgresUnavailable } from "./postgres-store";
import { bookLedger } from "./money";
import { addSites } from "./sites";


// The Worker's own fetch switch: path matching, query-parameter validation and
// which request gets which status and error code, the half a page renders its
// recovery state from. Payload contents are pinned by each read model's tests.

const NOW = new Date("2026-08-15T12:00:00.000Z");

/**
 * The build-time config `vite.config.ts` injects with `define`. Vitest loads
 * `vitest.config.ts`, which has no `define`; the fetch switch is the one
 * module that reads the injected values, so it gets empty stand-ins here.
 */
const INJECTED: Record<string, unknown> = {
  __MONTHLY_CAPS__: { dataUsd: 0 },
  __FLAG_DEFAULTS__: {},
  __PULL_CONFIG__: [],
  __OPERATOR_RATE__: 0,
  __FINDING_FLOOR__: 25,
  __INTEGRATIONS__: { catalog: [], assets: {} },
  __COUNTERS__: { assets: {} },
  __DASHBOARD__: {},
  __OS_TIME_ZONE__: "UTC",
  __NO_NIGHTLY_REPORT__: null,
  __SCHEDULES__: null,
  __SERP_PANEL__: { assets: {} },
  __SIGNAL_PANELS__: { assets: {} },
  __VALUE_EVENTS__: { assets: {} },
  __GA4_EVENT_PARAMS__: { assets: {} },
  __DOMAIN_COSTS__: [],
  __RECURRING_COSTS__: [],
  __ENTITIES__: [],
  __TASK_PROJECTS__: { spokes: [] },
  // A build substitutes `false` here, so the runner lane is dead code in every
  // deployed bundle.
  __RUNNER_LANE__: false,
  __RUNNER_DOOR__: null,
};

/**
 * Every ingest RPC the switch reached during one case, in order. The proxied
 * write routes do call ingest when a request gets that far, so "it refused"
 * cannot be read off the status alone; this is how a case says nothing left
 * the Worker.
 */
const ingestCalls: string[] = [];

/**
 * The INGEST Service Binding, as a double that refuses. The read routes never
 * proxy to ingest; for the write routes a request that clears the origin guard
 * fails loudly here, so a 403 case asserts the guard came first. Every RPC in
 * `TowerEnv["INGEST"]` is named here.
 */
function refusingIngest(): TowerEnv["INGEST"] {
  const refuse =
    (rpc: string) =>
    (): never => {
      ingestCalls.push(rpc);
      throw new Error(
        `the fetch switch called INGEST.${rpc}(); no route under test proxies to ingest`,
      );
    };
  return {
    // The one exception: every read route resolves its config through this,
    // so it answers as an unseeded store, the compiled config.
    getConfigDocuments: async (files: string[]) =>
      files.map((file) => ({
        file,
        body: null,
        source: "file" as const,
        version: null,
        updatedAt: null,
        updatedBy: null,
      })),
    applyConfigOps: refuse("applyConfigOps"),
    mediavineStatus: refuse('mediavineStatus'),
    saveMediavineSettings: refuse('saveMediavineSettings'),
    syncMediavine: refuse('syncMediavine'),
    discoverSites: refuse("discoverSites"),
    collectNow: refuse("collectNow"),
    readSiteIcons: refuse("readSiteIcons"),
    createAnnotation: refuse("createAnnotation"),
    readAssetState: refuse("readAssetState"),
    writeAssetColumn: refuse("writeAssetColumn"),
    createAsset: refuse("createAsset"),
    moveAsset: refuse("moveAsset"),
    calendarUpcoming: refuse("calendarUpcoming"),
    researchLookup: refuse("researchLookup"),
    proposeSearchTerms: refuse("proposeSearchTerms"),
    runScheduled: refuse("runScheduled"),
    fetch: refuse("fetch"),
    watchQueryHistory: refuse("watchQueryHistory"),
    setCredentialExpiry: refuse("setCredentialExpiry"),
    createWatchWindow: refuse("createWatchWindow"),
    backtestRule: refuse("backtestRule"),
    listCredentialSummaries: refuse("listCredentialSummaries"),
    putCredential: refuse("putCredential"),
    deleteCredential: refuse("deleteCredential"),
    probeCredential: refuse("probeCredential"),
    connectCredential: refuse("connectCredential"),
    discoverModelProvider: refuse("discoverModelProvider"),
    cloudflareD1: refuse('cloudflareD1'),
    backupCloudflareD1: refuse('backupCloudflareD1'),
    bingAiExports: refuse('bingAiExports'),
    putSiteToken: refuse("putSiteToken"),
    deleteSiteToken: refuse("deleteSiteToken"),
    beginGoogleOAuth: refuse("beginGoogleOAuth"),
    completeGoogleOAuth: refuse("completeGoogleOAuth"),
    discoverGoogleProperties: refuse("discoverGoogleProperties"),
    ga4Realtime: refuse("ga4Realtime"),
  };
}

let ctx: TestStore;
let env: TowerEnv;

/** A site in both stores the Worker reads (test/sites.ts). */
async function asset(raw: TestStore, id: string, name: string): Promise<void> {
  await addSites(raw, [{ id, domain: null, displayName: name, status: "live", senseOnly: 0, createdAt: "2026-01-01T00:00:00.000Z" }]);
}

/** The money the cases read: the same in every case and only ever read, so
 * booked once into this file's copy. */
const LEDGER = [
  { kind: "revenue", asset: "meadow.example", period: "2026-07", family: "ads", minor: 30000 },
  { kind: "revenue", asset: "meadow.example", period: "2026-08", family: "ads", minor: 44094 },
  { kind: "cost", asset: "meadow.example", period: "2026-08", family: "api", minor: 305 },
] as const;
async function bookLedgerOnce(): Promise<void> {
  if (!pg) return;
  await bookLedger(pg.call, LEDGER.map((row) => ({
    kind: row.kind, asset: row.asset, period: row.period, family: row.family, amount_minor: row.minor,
    booking_state: "estimated" as const, recorded_at: "2026-08-15T00:00:00.000Z" })));
}

/** An alert number this file's store never hands out. */
const NO_SUCH_ALERT = 404_404;

/** A same-origin request, the way the browser sends one: no `origin` header. */
function get(path: string): Request {
  return new Request(`https://tower.test${path}`);
}

/** A write the browser sends from the Tower's own page: the two headers a
 * same-origin `fetch` actually sets, plus a JSON body. */
function sameOrigin(path: string, method: string, body?: string): Request {
  return new Request(`https://tower.test${path}`, {
    method,
    headers: {
      origin: "https://tower.test",
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    },
    body,
  });
}

/** The same write, sent from somewhere else. */
function crossOrigin(path: string, method: string, body?: string): Request {
  return new Request(`https://tower.test${path}`, {
    method,
    headers: {
      origin: "https://elsewhere.test",
      "content-type": "application/json",
    },
    body,
  });
}

/** A call's context: the Worker closes its call's store through it. */
const CALL_CONTEXT = { waitUntil: (work: Promise<unknown>) => void work.catch(() => undefined) };

/** One request through the real switch, plus the two things every case asserts
 * on: the status, and the JSON body the page branches on. */
async function call(
  request: Request,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await worker.fetch(request, env, CALL_CONTEXT);
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  };
}

const stubInjected = () => { for (const [name, value] of Object.entries(INJECTED)) vi.stubGlobal(name, value); };
beforeAll(stubInjected);

afterAll(async () => {
  vi.unstubAllGlobals();
  await pg?.close();
});

/** This file's copy of the run's throwaway Postgres, or none where no
 * Postgres can start here. */
const unavailable = postgresUnavailable();
let pg: TestStore | undefined;


beforeEach(async () => {
  // The switch reads `new Date()` itself and "the latest month with rows" is
  // answered against it, so freezing the clock keeps the 404 case a missing
  // month rather than a future one. Only the clock: the Postgres driver's own
  // timers keep running.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);

  ingestCalls.length = 0;
  ctx = await createTestStore();
  pg = ctx;
  await asset(ctx, "meadow.example", "Meadow Board");
  await bookLedgerOnce();

  env = { NOTICEOS_WORKSPACE_PROFILE: 'standalone', INGEST: refusingIngest(), ...(pg ? { POSTGRES: { connectionString: pg.url } } : {}) };
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the Worker's fetch switch", () => {
  it('discovers models only for same-origin standalone requests', async () => {
    const fields = { LOCAL_MODEL_BASE_URL: 'https://models.example/v1', LOCAL_MODEL_API_TOKEN: 'synthetic' };
    const rpc = vi.fn(async () => ({ ok: true as const, models: ['example-model'] }));
    env.INGEST.discoverModelProvider = rpc;
    const path = '/api/integrations/local-model/models';
    expect(await call(sameOrigin(path, 'POST', JSON.stringify({ fields })))).toEqual({
      status: 200, body: { ok: true, models: ['example-model'] },
    });
    expect(rpc).toHaveBeenCalledWith({ fields });
    expect((await call(crossOrigin(path, 'POST', JSON.stringify({ fields })))).status).toBe(403);
    for (const profile of ['hosted', 'demo'] as const) {
      env.NOTICEOS_WORKSPACE_PROFILE = profile;
      expect((await call(sameOrigin(path, 'POST', JSON.stringify({ fields })))).status).toBe(403);
    }
    expect(rpc).toHaveBeenCalledTimes(1);
  });
  it('refuses foreign-origin D1 selection and export before forwarding to ingest', async () => {
    const path = '/api/integrations/cloudflare/d1', accountId = 'a'.repeat(32), databaseId = crypto.randomUUID();
    for (const [method, body] of [['PUT', { version: 1, accountId, targets: [{ databaseId, asset: 'example.com' }] }], ['POST', { accountId, databaseId }]] as const) {
      expect(await call(crossOrigin(path, method, JSON.stringify(body)))).toEqual({ status: 403, body: { error: 'forbidden' } });
    }
    expect(ingestCalls).toEqual([]);
  });
  it('forwards a same-origin Bing AI export to ingest and refuses foreign and oversized ones first', async () => {
    const path = '/api/integrations/bing-webmaster/ai-exports';
    const rpc = vi.fn(async (original: Request) => Response.json({ received: (await original.json()).file }, { status: 201 }));
    env.INGEST.bingAiExports = rpc;
    const body = JSON.stringify({ file: 'example.com_AIPageStatsReport_8_4_2026.csv', contentBase64: btoa('"Page","Citations"\n') });
    expect(await call(sameOrigin(path, 'POST', body))).toEqual({ status: 201, body: { received: 'example.com_AIPageStatsReport_8_4_2026.csv' } });
    expect(await call(crossOrigin(path, 'POST', body))).toEqual({ status: 403, body: { error: 'forbidden' } });
    const oversized = sameOrigin(path, 'POST', body);
    oversized.headers.set('content-length', String(BING_AI_EXPORT_BODY_MAX + 1));
    expect((await call(oversized)).status).toBe(413);
    expect(rpc).toHaveBeenCalledTimes(1);
  });
  it('asks the runner to rebuild an imported asset after the file is archived, even when the browser has gone', async () => {
    const path = '/api/integrations/bing-webmaster/ai-exports', batch = crypto.randomUUID();
    const asks: unknown[] = [], kept: Promise<unknown>[] = [];
    vi.stubGlobal('__RUNNER_DOOR__', 'http://127.0.0.1:4999');
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (init.method === undefined) return Response.json({ rebuilds: [{ asset: 'example.com', state: 'running' }], url });
      asks.push([url, JSON.parse(String(init.body))]);
      return Response.json({ rebuilds: [] });
    });
    try {
      const results = [{ outcome: 'imported', asset: 'example.com' }, { outcome: 'unchanged', asset: 'example.com' },
        { outcome: 'refused', error: 'unknown_asset' }, { outcome: 'imported', asset: 'old.example', archived: true }];
      let archive!: () => void;
      const archived = new Promise<void>(resolve => { archive = resolve; });
      env.INGEST.bingAiExports = async () => { await archived; return Response.json(results.shift()); };
      const body = (more: boolean) => JSON.stringify({ file: 'example.com_AIPageStatsReport_8_4_2026.csv', contentBase64: btoa('x'), batch, more });
      const post = (more: boolean) => worker.fetch(sameOrigin(path, 'POST', body(more)), env, { waitUntil: work => void kept.push(work) });
      const first = post(true);
      await vi.waitFor(() => expect(kept).toHaveLength(1));
      expect(asks).toEqual([]);
      archive();
      // The work the runtime keeps alive past the connection includes the request to the runner.
      await kept[0];
      const door = 'http://127.0.0.1:4999/api/runner/panel-rebuilds';
      expect(asks).toEqual([[door, { batch, asset: 'example.com', more: true }]]);
      expect(await (await first).json()).toEqual({ outcome: 'imported', asset: 'example.com' });
      for (const more of [true, true, false]) await post(more);
      expect(asks.slice(1)).toEqual([[door, { batch, asset: null, more: true }], [door, { batch, asset: null, more: true }],
        [door, { batch, asset: null, more: false }]]);
      // An import ingest could not answer still ends the batch it was the last file of.
      env.INGEST.bingAiExports = async () => { throw new Error('ingest stopped'); };
      expect((await post(false)).status).toBe(403);
      expect(asks).toHaveLength(5);
      expect(await call(get(`${path}?batch=${batch}`))).toEqual({ status: 200, body: { rebuilds: [{ asset: 'example.com', state: 'running' }] } });
      // An unreachable runner is an unknown rebuild and leaves the import as it was.
      vi.stubGlobal('fetch', async () => { throw new TypeError('connection refused'); });
      env.INGEST.bingAiExports = async () => Response.json({ outcome: 'imported', asset: 'example.com' }, { status: 201 });
      expect((await post(false)).status).toBe(201);
      expect(await call(get(`${path}?batch=${batch}`))).toEqual({ status: 200, body: { rebuilds: null } });
    } finally {
      vi.unstubAllGlobals();
      stubInjected();
    }
  });
  describe("/api/financials", () => {
    it("answers 200 with the payload for a month the ledger holds", async () => {
      const { status, body } = await call(get("/api/financials?period=2026-07"));

      expect(status).toBe(200);
      expect(body.period).toBe("2026-07");
      expect(body.periods).toEqual(["2026-07", "2026-08"]);
      expect(body.empty).toBe(false);
    });

    it("picks the latest month with rows when no period is asked for", async () => {
      const { status, body } = await call(get("/api/financials"));

      expect(status).toBe(200);
      expect(body.period).toBe("2026-08");
    });

    it("refuses a well-formed month with no rows as 404 period_not_found, carrying the months that exist", async () => {
      const { status, body } = await call(get("/api/financials?period=2026-05"));

      expect(status).toBe(404);
      expect(body.error).toBe("period_not_found");
      expect(body.banking).toMatchObject({ state: 'not-connected', snapshot: null });
      // A dead bookmark lands one click from a live month.
      expect(body.periods).toEqual(["2026-07", "2026-08"]);
    });

    it("refuses a malformed value as 400 period_malformed, carrying the same months", async () => {
      const { status, body } = await call(get("/api/financials?period=august"));

      expect(status).toBe(400);
      expect(body.error).toBe("period_malformed");
      expect(body.banking).toMatchObject({ state: 'not-connected', snapshot: null });
      expect(body.periods).toEqual(["2026-07", "2026-08"]);
    });
  });

  describe("the paths that answer without touching the store", () => {
    it("answers /api/health 200", async () => {
      const { status, body } = await call(get("/api/health"));

      expect(status).toBe(200);
      expect(body).toEqual({ ok: true });
    });

    it.each([["/api/collection-sources", undefined], ["/api/collection-sources", { source: "google", on: false, expect: 0 }],
      ["/api/customer-workspaces", { kind: "list" }]])("has no customer-mode address %s", async (address, body) => {
      const { status } = await call(new Request(`https://tower.test${address}`, body && { method: "POST",
        headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
      expect(status).toBe(404);
    });

    it("answers an unknown /api/* path 404 not_found", async () => {
      const { status, body } = await call(get("/api/nothing-here"));

      expect(status).toBe(404);
      expect(body).toEqual({ error: "not_found" });
    });

    it("refuses a cross-origin write 403 before it reads the body", async () => {
      const request = new Request(`https://tower.test/api/flags/${NO_SUCH_ALERT}`, {
        method: "PATCH",
        headers: {
          origin: "https://elsewhere.test",
          "content-type": "application/json" },
        body: JSON.stringify({ action: "acknowledge" }) });

      const { status, body } = await call(request);

      expect(status).toBe(403);
      expect(body).toEqual({ error: "forbidden" });
    });

    it("lets a same-origin write past the origin guard", async () => {
      // No alert has that number, so the write reaches the store and comes
      // back 409 flag_not_open: past the guard, and no further.
      const request = new Request(`https://tower.test/api/flags/${NO_SUCH_ALERT}`, {
        method: "PATCH",
        headers: {
          origin: "https://tower.test",
          "sec-fetch-site": "same-origin",
          "content-type": "application/json" },
        body: JSON.stringify({ action: "acknowledge" }) });

      const { status, body } = await call(request);

      expect(status).toBe(409);
      expect(body).toEqual({ error: "flag_not_open" });
    });
  });

  // Each read model has a payload test of its own; what is pinned here is
  // that the switch answers on that path at all.
  describe("the read models", () => {
    it("answers /api/wall 200 with the assembled payload", async () => {
      const { status, body } = await call(get("/api/wall"));

      expect(status).toBe(200);
      expect(typeof body.generatedAt).toBe("string");
      expect(Array.isArray(body.assets)).toBe(true);
    });

    it.skipIf(unavailable !== null)("answers /api/wall/feed 200 with the feed, apart from /api/wall", async () => {
      const { status, body } = await call(get("/api/wall/feed"));

      expect(status).toBe(200);
      expect(Array.isArray(body.items)).toBe(true);
      expect(typeof body.since).toBe("string");
      expect(body.limit).toBe(50);
    });

    it("answers /api/settings 200 without reading the store", async () => {
      const { status, body } = await call(get("/api/settings"));

      expect(status).toBe(200);
      // A pure builder over the injected config: the page an operator opens to
      // fix something must not go blank because the store is empty.
      expect(body.clock).toBeDefined();
      expect(body.budget).toBeDefined();
      expect(body.taskHub).toBeDefined();
    });

    it("answers /api/integrations 200 with the portfolio matrix", async () => {
      const { status, body } = await call(get("/api/integrations"));

      expect(status).toBe(200);
      expect(body.generatedAt).toBeDefined();
    });

    it("answers /api/work 200 with an empty board when no snapshot has landed", async () => {
      const { status, body } = await call(get("/api/work"));

      expect(status).toBe(200);
      expect(body.capturedAt).toBeNull();
      expect(body.projects).toEqual([]);
    });

    // The compiled config saves no task project and no snapshot has landed,
    // so no task source is connected.
    it("answers /api/task-source 200 with no task source connected", async () => {
      const { status, body } = await call(get("/api/task-source"));

      expect(status).toBe(200);
      expect(body).toEqual({
        connected: null,
        sources: [{ id: "snapshots", connected: false, projects: 0, readAt: null, failing: 0 }],
      });
    });

    it("answers /api/alerts/history 200 with the first page", async () => {
      const { status, body } = await call(get("/api/alerts/history"));

      expect(status).toBe(200);
      // Flag 7 is open, so the settled archive is empty, and an empty archive
      // is a page, not an error.
      expect(body.rows).toEqual([]);
      expect(body.total).toBe(0);
      expect(body.offset).toBe(0);
      expect(body.limit).toBe(ALERT_HISTORY_PAGE);
    });

    it.each([...STORED_READ_PATHS])("answers %s 200 in the read-only demo and refuses a write there", async (path) => {
      vi.stubGlobal("__DEMO_VIEWER__", { version: 1, synthetic: true, release: "1".repeat(40), scenarioHash: "2".repeat(64),
        workspaceId: ctx.workspaceId, cutoff: NOW.toISOString(), generatedAt: null });
      try {
        expect((await call(get(path))).status).toBe(200);
        expect(await call(sameOrigin(path, "POST", "{}"))).toMatchObject({ status: 403, body: { error: "demo_read_only" } });
      } finally {
        vi.stubGlobal("__DEMO_VIEWER__", null);
      }
    });

    it("dispatches /api/mcp to the MCP route rather than the 404 at the bottom", async () => {
      // The switch's half of `/api/mcp`: what the tools return is pinned by
      // test/mcp-route.test.ts. A GET proves the routing: the MCP route
      // refuses it with a 405 in JSON-RPC, where an unrouted path would come
      // back `{ error: "not_found" }` with a 404.
      const { status, body } = await call(get("/api/mcp"));

      expect(status).toBe(405);
      expect(body.jsonrpc).toBe("2.0");
      expect((body.error as { code: number }).code).toBe(-32600);
    });

    it("refuses a page param it cannot read, the way /api/financials refuses a month", async () => {
      // Both params arrive from a URL the operator can share, so both refuse
      // what they cannot read and both carry back what does exist.
      const { status, body } = await call(
        get("/api/alerts/history?offset=nonsense&limit=-4"),
      );

      expect(status).toBe(400);
      expect(body.error).toBe("page_malformed");
      expect(body.total).toBe(0);
      expect(body.limit).toBe(ALERT_HISTORY_PAGE);
    });
  });

  describe("the asset drill-down", () => {
    it("answers 200 with the whole unnamed page for an asset the store has", async () => {
      const { status, body } = await call(get("/api/assets/meadow.example"));

      expect(status).toBe(200);
      expect((body.asset as { id: string }).id).toBe("meadow.example");
      expect(body).not.toHaveProperty("view");
      expect(body).toHaveProperty("performance");
      expect(body).toHaveProperty("ledger");
    });

    it("answers 404 asset_not_found for one it does not, naming the id", async () => {
      const { status, body } = await call(get("/api/assets/nowhere.test"));

      expect(status).toBe(404);
      expect(body).toEqual({ error: "asset_not_found", id: "nowhere.test" });
    });

    it("answers 404 not_found for an empty id", async () => {
      const { status, body } = await call(get("/api/assets/"));

      expect(status).toBe(404);
      expect(body).toEqual({ error: "not_found" });
    });

    it("answers 404 not_found for a slash in the id", async () => {
      // Asset ids contain dots, never slashes, so the whole path remainder is
      // the id, and a remainder with a slash in it is a sub-path nothing claimed.
      const { status, body } = await call(get("/api/assets/meadow.example/nonsense"));

      expect(status).toBe(404);
      expect(body).toEqual({ error: "not_found" });
    });

    // `?view=` names the tab being drawn.
    it("answers one tab's view, named, without the sections it does not draw", async () => {
      const { status, body } = await call(get("/api/assets/meadow.example?view=alerts"));

      expect(status).toBe(200);
      expect(body.view).toBe("alerts");
      expect((body.asset as { id: string }).id).toBe("meadow.example");
      expect(body).toHaveProperty("flags");
      expect(body).not.toHaveProperty("performance");
      expect(body).not.toHaveProperty("ledger");
    });

    it("refuses a view no tab has, 400, rather than guessing one", async () => {
      const { status, body } = await call(get("/api/assets/meadow.example?view=everything"));

      expect(status).toBe(400);
      expect(body).toEqual({ error: "unknown_view", view: "everything" });
    });

    it("still answers 404 for an unknown asset whatever the view", async () => {
      const { status } = await call(get("/api/assets/nowhere.test?view=overview"));

      expect(status).toBe(404);
    });
  });

  // Locally the dev server's lanes answer these paths first (config-write-lane.ts
  // and task-lane.ts, both `enforce: "pre"`). What the Worker holds is the
  // deployed answer, the half no local run exercises.
  describe("deployed configuration and task capabilities", () => {
    it("enables configuration editing after a successful store read and names fallback values", async () => {
      const { status, body } = await call(get("/api/config"));

      expect(status).toBe(200);
      // A missing document uses the compiled value and does not imply a
      // missing database table.
      expect(body).toMatchObject({
        writable: true,
        reason: null,
      });
      expect((body as { sources: Record<string, string> }).sources["config/tower.json"]).toBe(
        "file",
      );
    });

    it("sends a configuration write to ingest and reports its connection failure safely", async () => {
      await expect(
        call(sameOrigin("/api/config", "PUT", JSON.stringify({ ops: [] }))),
      ).resolves.toEqual({ status: 503, body: { error: "store_unavailable", detail: CONFIG_STORE_NOT_READY_REASON } });
      expect(ingestCalls).toContain("applyConfigOps");
    });

    it("says on /api/tasks/capabilities that the hub is not live here", async () => {
      const { status, body } = await call(get("/api/tasks/capabilities"));

      expect(status).toBe(200);
      expect(body).toEqual({ live: false, reason: READ_ONLY_DEPLOYMENT });
    });

    it("refuses every other task path 501 with the reason, reads included", async () => {
      for (const path of ["/api/tasks", "/api/tasks/ro-1234", "/api/gates/ro-1234"]) {
        const { status, body } = await call(get(path));

        expect(status, path).toBe(501);
        expect(body, path).toEqual({
          error: "read_only_deployment",
          detail: READ_ONLY_TASKS_REFUSAL,
        });
      }
    });
  });

  describe.skipIf(unavailable !== null)("PATCH /api/flags/:id", () => {
    /** One open condition: this file's store numbers it, so each case names
     * the alert by what it got back. */
    let id: number;
    beforeEach(async () => {
      id = await storeAlert(pg!.call, {
        asset: "meadow.example",
        firedAt: "2026-08-14T09:00:00.000Z",
        severity: "warn",
        kind: "anomaly",
        metric: "clicks",
        message: "a condition",
        ruleId: "clicks-drop",
      });
    });
    const disposition = async () => ({ disposition: (await readAlert(pg!.call, id))!.disposition });

    it("dispositions an open flag 200", async () => {
      const { status, body } = await call(
        sameOrigin(`/api/flags/${id}`, "PATCH", JSON.stringify({ action: "acknowledge" })),
      );

      expect(status).toBe(200);
      expect(body.ok).toBe(true);
      expect(await disposition()).toEqual({ disposition: "ack" });
    });

    it("refuses a cross-origin disposition 403", async () => {
      const { status, body } = await call(
        crossOrigin(`/api/flags/${id}`, "PATCH", JSON.stringify({ action: "acknowledge" })),
      );

      expect(status).toBe(403);
      expect(body).toEqual({ error: "forbidden" });
      expect(await disposition()).toEqual({
        disposition: null,
      });
    });

    it("refuses a body it cannot parse 400", async () => {
      const { status, body } = await call(sameOrigin(`/api/flags/${id}`, "PATCH", "{not json"));

      expect(status).toBe(400);
      expect(body).toEqual({ error: "bad_request" });
    });
  });

  // These two do proxy to ingest when a request gets that far, so the status
  // alone cannot say the origin guard ran: `ingestCalls` is what makes the
  // assertion real.
  describe("the ingest-proxied writes", () => {
    it("refuses a cross-origin PATCH /api/assets/:id 403 before the binding", async () => {
      const { status, body } = await call(
        crossOrigin(
          "/api/assets/meadow.example",
          "PATCH",
          JSON.stringify({ column: "status", expect: "live", value: "retired" }),
        ),
      );

      expect(status).toBe(403);
      expect(body).toEqual({ error: "forbidden" });
      expect(ingestCalls).toEqual([]);
      expect(await readSite(ctx.call, "meadow.example")).toMatchObject({ status: "live" });
    });

    it("refuses a cross-origin POST /api/assets 403 before the binding", async () => {
      const { status, body } = await call(
        crossOrigin(
          "/api/assets",
          "POST",
          JSON.stringify({ id: "elsewhere.test", displayName: "Elsewhere" }),
        ),
      );

      expect(status).toBe(403);
      expect(body).toEqual({ error: "forbidden" });
      expect(ingestCalls).toEqual([]);
      expect(await readSites(ctx.call)).toHaveLength(1);
    });

    // A site is archived, never deleted. The verb is refused rather than read
    // as the GET beside it.
    it("refuses DELETE /api/assets/:id 405, reading and removing nothing", async () => {
      const response = await worker.fetch(sameOrigin("/api/assets/meadow.example", "DELETE"), env, CALL_CONTEXT);

      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("GET, PATCH");
      expect(await response.text()).toBe("");
      expect(ingestCalls).toEqual([]);
      expect(await readSites(ctx.call)).toHaveLength(1);
    });
  });
});

it('the fixed native backup path forwards only standalone machine requests before opening Tower SQL', async () => {
  const saved = { ok: true };
  const rpc = vi.fn(async (original: Request) => {
    expect(original.url).toBe('https://tower.test/api/backup/cloudflare-d1');
    expect(original.headers.get('authorization')).toBe('Bearer synthetic');
    return Response.json(saved);
  });
  env.INGEST.backupCloudflareD1 = rpc;
  const response = await call(new Request('https://tower.test/api/backup/cloudflare-d1', { headers: { authorization: 'Bearer synthetic' } }));
  expect(response).toEqual({ status: 200, body: saved }); expect(rpc).toHaveBeenCalledTimes(1);
});
it('browser, hosted and demo requests never reach the machine backup receiver', async () => {
  const rpc = vi.fn(async () => Response.json({})); env.INGEST.backupCloudflareD1 = rpc;
  expect((await call(sameOrigin('/api/backup/cloudflare-d1', 'POST', '{}'))).status).toBe(403);
  for (const profile of ['hosted', 'demo'] as const) {
    env.NOTICEOS_WORKSPACE_PROFILE = profile;
    expect((await call(new Request('https://tower.test/api/backup/cloudflare-d1'))).status).toBe(403);
  }
  expect(rpc).not.toHaveBeenCalled();
});
