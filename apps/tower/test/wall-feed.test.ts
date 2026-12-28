// @vitest-environment node
//
// The Wall's live feed: one stored row per source, placed around the window
// (6 PM yesterday in the OS time zone), stated once each, newest first, with
// the three fold rules and nothing outside the window. The query half: a fixed
// number of statements per request, every event table searched through an index.

import type { SqlValue, WorkspaceStore } from "@noticeos/postgres";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bookLedger, writeMediavine } from "./money";
import {
  FEED_ANNOTATIONS_SQL,
  FEED_CONFIG_SQL,
  FEED_DUMPS_SQL,
  FEED_FLAGS_FIRED_SQL,
  FEED_FLAGS_RESOLVED_SQL,
  FEED_HEALTH_SQL,
  FEED_HYGIENE_SQL,
  FEED_INSIGHTS_SQL,
  FEED_JOBS_SQL,
  FEED_JOB_SUCCESSES_SQL,
  FEED_LEDGER_SQL,
  FEED_MEDIAVINE_RUNS_SQL,
  FEED_PULSES_SQL,
  FEED_RESEARCH_SQL,
  FEED_REVENUE_SQL,
  FEED_SIGNAL_FAILURES_SQL,
  FEED_SIGNAL_LATEST_SQL,
  FEED_SOURCE_STATE_SQL,
  FEED_TASKS_SQL,
  FEED_WORK_SQL,
  buildWallFeed,
  handleWallFeedRequest,
} from "../worker/wall-feed";
import { WALL_FEED_KINDS, WALL_FEED_TASK_MAX_WORDS, feedSentence, feedWindowStart, feedWordCount, type WallFeedItem } from "../shared/wall-feed";
import { osDeployAnnotation } from "../../../scripts/os-deploy-events.mjs";
import { REALTIME_ATTEMPT_EVIDENCE, declineSearchTermsChange, proposeSearchTermsOp } from "@noticeos/contract";
import { type AlertRow, storeAlerts, storeReports } from "./alert-rows";
import { writeSignalRun } from "./collected-metrics";
import { storeChanges } from "./change-rows";
import { createTestStore, type TestStore, postgresUnavailable, recordingStore } from "./postgres-store";

import { writeArchiveRuns, writeInsightSnapshots, writeResearch, type TestArchiveRun, type TestInsightSnapshot } from "./provider-reports";
import { addSites } from "./sites";

/** 12:30 PDT on Tuesday 22 September — the Wall fixture's own clock. */
const NOW = new Date("2026-09-22T19:30:00.000Z");
const ZONE = "America/Los_Angeles";
/** 6 PM PDT on Monday 21 September. */
const SINCE = "2026-09-22T01:00:00.000Z";
const at = (hhmm: string, day = "2026-09-22") => `${day}T${hhmm}:00.000Z`;

/** A site, in both of the test's stores (test/sites.ts). */
async function asset(raw: TestStore, id: string, name: string, isOs = 0): Promise<void> {
  await addSites(raw, [{ id, displayName: name, status: "live", senseOnly: 0, isOs, createdAt: "2026-01-01T00:00:00.000Z" }]);
}

function flag(a: string, firedAt: string, message: string, severity = "warn", resolvedAt: string | null = null): AlertRow {
  return { asset: a, firedAt, severity, kind: "anomaly", metric: null, message, ruleId: "feed-test-rule", ruleInputs: null, resolvedAt };
}

/** One collection run; the store must already hold its site. */
async function signalRun(store: WorkspaceStore, id: string, a: string, integration: "ga4" | "gsc" | "bing-webmaster", finishedAt: string, ok = true): Promise<void> {
  await writeSignalRun(store, {
    id, asset: a, integration, credentialRef: "cred", propertyRef: "prop", finishedAt, status: ok ? "success" : "error",
    windowStart: "2026-09-01", windowEnd: "2026-09-21", providerRows: 0, observationCount: 0,
    errorCode: ok ? null : "403", errorMessage: ok ? null : "denied",
  });
}

/** One provider report run, as `seedProviderReports` writes it. */
function dump(id: string, a: string, integration: string, finishedAt: string, costUsd: number, ok = true): TestArchiveRun {
  return {
    id, asset: a, integration, report: "report", credential_ref: "cred", property_ref: "prop", report_date: "2026-09-21",
    finished_at: finishedAt, status: ok ? "success" : "error", provider_rows: 1, request_count: 1, object_key: `obj/${id}`,
    object_bytes: 10, error_code: "provider", error_message: "failed", provider_cost_usd: costUsd,
  };
}

/** A source's transition, with the target it is about. */
async function health(pg: TestStore, eventId: string, provider: string, capability: string, a: string, recordedAt: string,
  kind: "failed" | "recovered", evidenceSource: string, evidenceId: string, failureKind = "access"): Promise<void> {
  await pg.call.write(async (tx) => {
    const [target] = await tx.query<{ seq: string }>(
      `INSERT INTO noticeos.capability_targets (workspace_id, provider, connection_revision, capability, asset_id, target_id, family)
       VALUES ($1, $2, 'rev', $3, $4, 'target', '') RETURNING target_seq::text AS seq`,
      [tx.workspaceId, provider, capability, a],
    );
    const failure = kind === "failed" ? failureKind : null;
    await tx.execute(
      `INSERT INTO noticeos.integration_health_events (workspace_id, event_id, target_seq, attempt_id, started_at, recorded_at,
         kind, failure_kind, safe_code, evidence_source, evidence_id)
       VALUES ($1, $2, $3::bigint, $4, $5::timestamptz, $5::timestamptz, $6, $7, $8, $9, $10)`,
      [tx.workspaceId, eventId, target!.seq, `attempt-${eventId}`, recordedAt, kind, failure, failure, evidenceSource, evidenceId],
    );
  });
}

/** A filed task: its id, title and time, and who filed it with which model when the snapshot names them. */
type Filed = [id: string, title: string, createdAt: string, filedBy?: string, filedModel?: string];

/** A task-hub photograph. */
async function snapshot(
  store: WorkspaceStore,
  capturedAt: string,
  closed: Record<string, [id: string, title: string, closedAt: string, resolution?: string][]>,
  created: Record<string, Filed[]> = {},
  work: Record<string, { kind: "claimed" | "closed" | "chosen"; taskId: string; title: string; by: string; model?: string; evidence?: string; at: string;
    option?: string; label?: string; resolution?: string }[]> = {},
): Promise<void> {
  // The shape the store keeps for a photograph a newer one replaced
  // (supersededPayload, workers/ingest/src/task-snapshots.ts): only the two
  // lists the feed reads, each item its id, title and time, and a new task's
  // filer and model. The newest one also names who claimed and closed work
  // (`recentWork`).
  const projects = [...new Set([...Object.keys(closed), ...Object.keys(created), ...Object.keys(work)])].map((a) => ({
    asset: a, ok: true,
    counts: { open: 0, ready: 0, inProgress: 0, blocked: 0, closedRecent: closed[a]?.length ?? 0 },
    recentlyClosed: (closed[a] ?? []).map(([id, title, closedAt, resolution]) => ({ id, title, closedAt, ...(resolution ? { resolution } : {}) })),
    ...(created[a]
      ? { recentlyCreated: created[a].map(([id, title, createdAt, filedBy, filedModel]) => ({ id, title, createdAt,
          ...(filedBy ? { filedBy } : {}), ...(filedModel ? { filedModel } : {}) })) }
      : {}),
    ...(work[a] ? { recentWork: work[a] } : {}),
  }));
  await store.write((tx) =>
    tx.execute(
      `INSERT INTO noticeos.task_snapshots (workspace_id, captured_at, payload) VALUES ($1::uuid, $2::timestamptz, $3::jsonb)`,
      [tx.workspaceId, capturedAt, JSON.stringify({ projects })],
    ),
  );
}

function insight(id: string, a: string, generatedAt: string, findings: [string, string][]): TestInsightSnapshot {
  return { id, asset: a, generated_at: generatedAt, payload: JSON.stringify({ items: findings.map(([key, title]) => ({ key, title })) }) };
}

/**
 * The fixture, newest first as the feed must state it (UTC; PDT is −7h):
 *
 *   19:24 task done      Recipes   (seen in two photographs; claude closed it)
 *   19:11 new task       Medley     (filed; in two photographs)
 *   18:59 collected      Google · 3 sites, none failed (18:44 run superseded)
 *   18:40 source failed  Codes (health event + its failed run: one line)
 *   18:38 task done      Codes
 *   18:15 new finding    Recipes   (the newest analysis's new key)
 *   18:15 insights       refreshed for 2 sites
 *   18:00 collected      Bing · Medley (the run that brought it back)
 *   18:00 source back    Medley
 *   17:40 chosen         Recipes   (Dana picked one of a task's choices)
 *   17:30 alert          Recipes
 *   17:05 task claimed   Recipes   (by claude)
 *   16:15 revenue        2 sites reported $55.25 for Sep 21
 *   16:14 collected      Mediavine · 2 sites, none failed
 *   16:00 resolved       Medley
 *   15:30 cost           DataForSEO · $0.12 for 1 lookup
 *   15:02 collected      DataForSEO · 2 sites, none failed
 *   15:02 cost           DataForSEO · $0.41 for 2 reports
 *   14:25 task done      Feed reads the store
 *   14:20 task done      Feed folds runs
 *   14:15 task done      Score table loads
 *   14:10 won't do       Feed drops the old ticker (closed with nothing shipped)
 *   14:00 source failed  Money (a failed PostHog report, no health event)
 *   13:00 cost           Booked $12.00 infra cost (System)
 *   12:00 setting saved
 *   11:05 job failed     Backups
 *   11:00 collected      Site checks · Recipes
 *   10:00 nightly report 4 sites
 *   03:00 change         Medley (an incident annotation)
 *   02:40 deployed       System (7:40 PM yesterday, inside the window)
 *
 * And outside it (00:30, before 6 PM PDT yesterday): an alert, a task, a
 * report, a deploy.
 */
async function seed(raw: TestStore): Promise<void> {
  // The OS row's stored name is one every line still reads as System.
  await asset(raw, "os.example.com", "ReindexOS", 1);
  await asset(raw, "recipes.example.com", "Recipes");
  await asset(raw, "medley.example.com", "Medley");
  await asset(raw, "lantern.example.com", "Lantern");
  await asset(raw, "codes.example.com", "Codes");
  await asset(raw, "money.example.com", "Money");

}

/** Mediavine's revenue and the money booked, once the sites are there: two
 * sites reported Sep 21 (and revised Sep 20, which is not news), and the OS
 * booked its infra cost. */
async function seedMoney(store: WorkspaceStore): Promise<void> {
  await writeMediavine(store, ([["mv-mp", "recipes.example.com", 4110], ["mv-nom", "medley.example.com", 1415]] as const).map(([site, a, cents]) => ({
    id: `run-${site}`, asset: a, siteId: site, start: "2026-09-15", end: "2026-09-21", attemptedAt: at("16:14"),
    days: [["2026-09-20", 999], ["2026-09-21", cents]] as [string, number][], recordedAt: at("16:15"),
  })));
  await writeMediavine(store, [{ id: "still-waiting", asset: "money.example.com", siteId: "mv-money",
    start: "2026-09-21", end: "2026-09-21", attemptedAt: at("16:14"), outcome: "incomplete" }]);
  await bookLedger(store, [{ kind: "cost", asset: "os.example.com", period: "2026-09", family: "infra", amount_minor: 1200,
    booking_state: "reconciled", recorded_at: at("13:00") }]);
}

/** The paid reports and lookups and the insights, in a store already holding
 * their sites. */
async function seedProviderReports(store: WorkspaceStore): Promise<void> {
  // DataForSEO paid reports, and a PostHog report that failed with no
  // transition recorded — still its own line.
  await writeArchiveRuns(store, [
    dump("d-mp", "recipes.example.com", "dataforseo", at("15:02"), 0.2),
    dump("d-nom", "medley.example.com", "dataforseo", at("15:01"), 0.21),
    dump("p-fin", "money.example.com", "posthog", at("14:00"), 0, false),
  ]);
  await writeResearch(store, [{
    asset: "recipes.example.com", endpoint: "labs/overview", params_sha256: "a".repeat(64), question: "overview",
    cost_usd: 0.12, actor: "collector", bought_at: at("15:30"),
  }]);
  // Insights: Recipes's newest analysis adds one finding; Medley's first ever.
  await writeInsightSnapshots(store, [
    insight("i-mp-old", "recipes.example.com", at("06:00", "2026-09-20"), [["k-a", "Sitemap steady"]]),
    insight("i-mp", "recipes.example.com", at("18:15"), [["k-a", "Sitemap steady"], ["k-b", "Recipe pages gained 40 clicks"]]),
    insight("i-nom", "medley.example.com", at("18:14"), [["k-c", "First look"]]),
  ]);
}

/** `seed`'s alerts and nightly reports, in a store already holding its sites. */
async function seedAlertsAndReports(store: WorkspaceStore): Promise<void> {
  // Alerts: one fired, one resolved, one fired before the window.
  await storeAlerts(store, [
    flag("recipes.example.com", at("17:30"), "Plans saved well below normal — 19 vs ~58/day"),
    flag("medley.example.com", at("10:00", "2026-09-21"), "Catalog imports stalled", "error", at("16:00")),
    flag("medley.example.com", at("00:30"), "Old news from before the window"),
  ]);
  // Nightly reports for Sep 21 from four sites, and one from before the window.
  await storeReports(store, [
    ...["recipes.example.com", "medley.example.com", "codes.example.com", "os.example.com"].map((a) => ({
      asset: a, date: "2026-09-21", receivedAt: at("10:00"), envelope: {},
    })),
    { asset: "money.example.com", date: "2026-09-20", receivedAt: at("00:30"), envelope: {} },
  ]);
}

/** The fixture's collection runs: Google, two runs for Recipes (the older is
 * superseded), one each for Medley and Money, and Codes's failure; Bing, the
 * run that brought Medley back. */
async function seedSignalRuns(store: WorkspaceStore): Promise<void> {
  await signalRun(store, "g-mp-old", "recipes.example.com", "ga4", at("18:44"));
  await signalRun(store, "g-mp", "recipes.example.com", "ga4", at("18:59"));
  await signalRun(store, "g-mp-gsc", "recipes.example.com", "gsc", at("18:58"));
  await signalRun(store, "g-nom", "medley.example.com", "ga4", at("18:59"));
  await signalRun(store, "g-fin", "money.example.com", "ga4", at("18:58"));
  await signalRun(store, "g-ac-fail", "codes.example.com", "ga4", at("18:40"), false);
  await signalRun(store, "b-nom", "medley.example.com", "bing-webmaster", at("18:00"));
}

/** The seed's rows on Postgres: the collection runs, the paid reports and
 * lookups and the insights, two sources' transitions, the nightly site
 * checks, the alerts and nightly reports, the deploys and changes, the setting
 * saved at noon, the backup that failed at 11:05, and the task hub's photographs. */
async function seedPostgres(pg: TestStore): Promise<void> {
  await seedSignalRuns(pg.call);
  await seedProviderReports(pg.call);
  // The task hub: an early photograph holds four closures the newest no
  // longer does (five later ones pushed them out); ro-9 is in two, and ro-11
  // closed as won't do.
  await snapshot(pg.call, at("14:30"), {
    "os.example.com": [["ro-9", "Feed reads the store", at("14:25")], ["ro-10", "Feed folds runs", at("14:20")],
      ["ro-11", "Feed drops the old ticker", at("14:10"), "wont-do"], ["ro-0", "Before the window", at("00:30")]],
    "lantern.example.com": [["pb-1", "Score table loads", at("14:15")]],
  });
  await snapshot(pg.call, at("16:00"), { "os.example.com": [["ro-9", "Feed reads the store", at("14:25")]] });
  // Newly filed work: one task inside the window, in two photographs; one
  // filed before it.
  await snapshot(pg.call, at("19:15"), {}, { "medley.example.com": [["mn-7", "Catalog import skips closed stores", at("19:11")]] });
  await snapshot(pg.call, at("19:25"), {
    "recipes.example.com": [["md-1", "Recipe cards load faster", at("19:24")]],
    "codes.example.com": [["ac-1", "Lookup page shows the local time", at("18:38")]],
  }, {
    "medley.example.com": [["mn-7", "Catalog import skips closed stores", at("19:11")], ["mn-1", "Filed long ago", at("00:10")]],
  }, {
    // Who did it: md-1's close names its closer; a claim is its own line; a
    // claim before the window is not; a person's pick is its own line.
    "recipes.example.com": [
      { kind: "closed", taskId: "md-1", title: "Recipe cards load faster", by: "claude", model: "Opus 5.5", evidence: "Cards load in 0.8s · 3f2a91c", at: at("19:24") },
      { kind: "chosen", taskId: "md-2", title: "Pick the recipe card layout", by: "Dana", at: at("17:40"), option: "b", label: "Two columns" },
      { kind: "claimed", taskId: "md-1", title: "Recipe cards load faster", by: "claude", model: "Opus 5.5", at: at("17:05") },
      { kind: "claimed", taskId: "md-0", title: "Claimed long ago", by: "claude", at: at("00:20") },
    ],
  });
  await health(pg, "ev-ac", "google", "ga4-daily", "codes.example.com", at("18:40"), "failed", "signal_runs", "g-ac-fail");
  await health(pg, "ev-nom", "bing-webmaster", "bing-daily", "medley.example.com", at("18:00"), "recovered", "signal_runs", "b-nom");
  await seedAlertsAndReports(pg.call);
  // Deploys and changes: one before the window.
  await storeChanges(pg.call, [
    { asset: "os.example.com", at: at("02:40"), kind: "deploy", ref: "abc1234def" },
    { asset: "medley.example.com", at: at("03:00"), kind: "incident", note: "Checkout outage" },
    { asset: "medley.example.com", at: at("00:30"), kind: "deploy", ref: "old" },
  ]);
  await pg.store.inWorkspace(pg.workspaceId, (tx) =>
    tx.execute(
      `INSERT INTO noticeos.hygiene_checks (workspace_id, asset_id, check_id, observed_at, observed_on, status, value_num)
       SELECT $1::uuid, 'recipes.example.com', c.check_id, $2::timestamptz, '2026-09-22', 'ok', 1
         FROM unnest(ARRAY['html-depth', 'robots-ai-access', 'sitemap', 'page-structure']) AS c(check_id)`,
      [tx.workspaceId, at("11:00")],
    ),
  );
  await pg.store.inWorkspace(pg.workspaceId, async (tx) => {
    await tx.execute(
      `INSERT INTO noticeos.config_documents (workspace_id, document_key, body, version, updated_at, updated_by)
       VALUES ($1::uuid, 'tower', '{}', 2, $2::timestamptz, 'operator')`,
      [tx.workspaceId, at("12:00")],
    );
    await tx.execute(
      `INSERT INTO noticeos.config_changes (workspace_id, document_key, ops, reason, actor, version_before, version_after, changed_at)
       VALUES ($1::uuid, 'tower', '[]', 'Moved the feed to the right', 'operator', 1, 2, $2::timestamptz)`,
      [tx.workspaceId, at("12:00")],
    );
  });
  await pg.call.write((tx) =>
    tx.execute(
      `INSERT INTO noticeos.job_runs (workspace_id, job, started_at, finished_at, outcome, detail, recorded_at)
       VALUES ($1::uuid, 'backup', $2::timestamptz, $3::timestamptz, 'failed', 'disk full', $3::timestamptz)`,
      [tx.workspaceId, at("11:04"), at("11:05")],
    ),
  );
}

const DEPS = { now: NOW, osTimeZone: ZONE };
const unavailable = postgresUnavailable();
const needsPostgres = describe.skipIf(unavailable !== null);

needsPostgres("pending realtime evidence", () => {
  it("shows one recorded realtime incident and keeps an independent failed firing", async () => {
    const pg = await createTestStore();
    try {
      await asset(pg, "fixture.example", "Fixture");
      await health(pg, "traffic-failure", "google", "ga4-realtime", "fixture.example", at("12:00"), "failed", "live", "traffic");
      await pg.call.write(tx => tx.execute(
        `INSERT INTO noticeos.job_runs (workspace_id, job, started_at, finished_at, outcome, recorded_at)
         VALUES ($1, $2, $3::timestamptz, $3::timestamptz, 'ran', $3::timestamptz),
                ($1, $2, $4::timestamptz, $4::timestamptz, 'failed', $4::timestamptz)`,
        [tx.workspaceId, "cron * * * * *", at("12:00"), at("12:10")],
      ));
      const { items } = await buildWallFeed(pg.call, DEPS);
      expect(items.map(item => [item.at, item.kind, item.asset])).toEqual([
        [at("12:10"), "job-failed", null],
        [at("12:00"), "source-failed", "fixture.example"],
      ]);
    } finally { await pg.close(); }
  });

  it("folds activity-comparison failures with their asset count and keeps other failures separate", async () => {
    const pg = await createTestStore();
    try {
      await asset(pg, "first.example", "First");
      await asset(pg, "second.example", "Second");
      await health(pg, "comparison-first", "google", "ga4-comparison", "first.example", at("12:00"), "failed", "live", "comparison-1");
      await health(pg, "comparison-second", "google", "ga4-comparison", "second.example", at("12:01"), "failed", "live", "comparison-2");
      await health(pg, "realtime-second", "google", "ga4-realtime", "second.example", at("12:02"), "failed", "live", "traffic");
      const { items } = await buildWallFeed(pg.call, DEPS);
      expect(items).toMatchObject([
        { kind: "source-failed", text: "Realtime traffic: access denied", asset: "second.example", count: 1 },
        { kind: "source-failed", text: "Activity comparison: access denied", asset: null, site: "First and Second", count: 2 },
      ]);
    } finally { await pg.close(); }
  });

  it("never projects raw checks into Source failed or Source back, while retaining confirmed events", async () => {
    const pg = await createTestStore();
    try {
      await asset(pg, "fixture.example", "Fixture");
      await health(pg, "raw-check", "google", "ga4-realtime", "fixture.example", at("12:00"), "failed", REALTIME_ATTEMPT_EVIDENCE, "attempt-at-12");
      expect((await buildWallFeed(pg.call, DEPS)).items.filter(item => item.kind === "source-failed" || item.kind === "source-back")).toEqual([]);
      await pg.call.write(async tx => {
        const [row] = await tx.query<{ seq: string }>(`SELECT target_seq::text AS seq FROM noticeos.capability_targets WHERE asset_id = 'fixture.example'`);
        await tx.execute(`INSERT INTO noticeos.integration_health_events
          (workspace_id,event_id,target_seq,attempt_id,started_at,recorded_at,kind,failure_kind,safe_code,evidence_source,evidence_id)
          VALUES ($1,'confirmed',$2::bigint,'attempt-3',$3::timestamptz,$4::timestamptz,'failed','network','network','live','third'),
                 ($1,'recovered',$2::bigint,'attempt-4',$5::timestamptz,$5::timestamptz,'recovered',NULL,NULL,'live','fourth')`,
          [tx.workspaceId, row!.seq, at("12:00"), at("12:02"), at("12:03")]);
      });
      expect((await buildWallFeed(pg.call, DEPS)).items.filter(item => item.kind === "source-failed" || item.kind === "source-back").map(item => [item.kind, item.label, item.text]))
        .toEqual([["source-failed", "Recovered", "Realtime traffic: network error, now working"]]);
    } finally { await pg.close(); }
  });
});

describe("the feed's window", () => {
  it("opens at 6 PM yesterday in the OS time zone, across both DST changes", () => {
    expect(feedWindowStart(NOW, ZONE)).toBe(SINCE);
    expect(feedWindowStart(NOW, "UTC")).toBe("2026-09-21T18:00:00.000Z");
    // 1 AM PDT is still "today" there; yesterday's evening is the window.
    expect(feedWindowStart(new Date("2026-09-22T08:00:00.000Z"), ZONE)).toBe(SINCE);
    // The evening before the fall change is still PDT; before the spring one, PST.
    expect(feedWindowStart(new Date("2026-11-01T20:00:00.000Z"), ZONE)).toBe("2026-11-01T01:00:00.000Z");
    expect(feedWindowStart(new Date("2026-03-09T19:00:00.000Z"), ZONE)).toBe("2026-03-09T01:00:00.000Z");
    expect(feedWindowStart(new Date("2026-03-08T19:00:00.000Z"), ZONE)).toBe("2026-03-08T02:00:00.000Z");
    expect(feedWindowStart(NOW, "Not/AZone")).toBe("2026-09-21T18:00:00.000Z");
  });

  // The task store keeps two days of photographs for this window, sized on a
  // 31-hour reach (WALL_FEED_REACH_HOURS, workers/ingest/src/task-snapshots.ts).
  // A longer reach would read photographs already pruned.
  it("never reaches back more than 31 hours, across a fall-back night", () => {
    let longest = 0;
    for (const zone of ["UTC", "America/Los_Angeles", "Australia/Lord_Howe", "Asia/Kathmandu"]) {
      const from = Date.parse(zone === "Australia/Lord_Howe" ? "2026-04-03T00:00:00.000Z" : "2026-10-30T00:00:00.000Z");
      for (let at = from; at < from + 5 * 86_400_000; at += 15 * 60_000) {
        longest = Math.max(longest, (at - Date.parse(feedWindowStart(new Date(at), zone))) / 3_600_000);
      }
    }
    expect(longest).toBeGreaterThan(30);
    expect(longest).toBeLessThanOrEqual(31);
  });

  it("cuts a line to twelve words", () => {
    expect(feedSentence("one two three")).toBe("one two three");
    const cut = feedSentence("The Tower serves one feed of what just happened across tasks, alerts, sources, collections and money");
    expect(feedWordCount(cut)).toBe(12);
    expect(cut.endsWith("…")).toBe(true);
  });
});

needsPostgres("buildWallFeed", () => {
  let ctx: TestStore;
  let pg: TestStore;
  beforeEach(async () => {
    ctx = await createTestStore();
    await seed(ctx);
    pg = ctx;
    await seedPostgres(pg);
    await seedMoney(pg.call);
  });
  afterEach(async () => {
    await pg.close();
  });

  const lines = (items: WallFeedItem[]) => items.map((item) => `${item.at.slice(11, 16)} ${item.kind} ${item.site ?? "-"} · ${item.text}`);

  it("omits reload and shutdown interruptions while retaining genuine failed jobs", async () => {
    await pg.call.write(tx => tx.execute(
      `INSERT INTO noticeos.job_runs (workspace_id, job, started_at, finished_at, outcome, detail, recorded_at)
       VALUES ($1::uuid, 'cron * * * * *', $2::timestamptz, $2::timestamptz, 'skipped', 'interrupted: server reloading', $2::timestamptz),
              ($1::uuid, 'cron * * * * *', $3::timestamptz, $3::timestamptz, 'skipped', 'interrupted: runner shutting down', $3::timestamptz),
              ($1::uuid, 'cron * * * * *', $4::timestamptz, $4::timestamptz, 'failed', 'HTTP 500', $4::timestamptz)`,
      [tx.workspaceId, at("13:00"), at("13:01"), at("13:02")],
    ));
    const feed = await buildWallFeed(pg.call, DEPS);
    const realtime = feed.items.filter(item => item.kind === "job-failed" && item.text.includes("Realtime traffic"));
    expect(realtime).toHaveLength(1);
    expect(realtime[0]?.at).toBe(at("13:02"));
    expect(realtime[0]?.text).toBe("Realtime traffic failed");
  });

  it("shows only the latest pending revenue report and keeps real failures visible", async () => {
    const day = "2026-09-21";
    await writeMediavine(pg.call, [
      { id: "older-wait", asset: "money.example.com", siteId: "mv-money", start: day, end: day, attemptedAt: at("15:14"), outcome: "incomplete" },
      { id: "published-later", asset: "recipes.example.com", siteId: "mv-mp", start: day, end: day, attemptedAt: at("15:14"), outcome: "incomplete" },
      { id: "provider-error", asset: "codes.example.com", siteId: "mv-codes", start: day, end: day, attemptedAt: at("16:14"), outcome: "failed" },
    ]);
    await health(pg, "legacy-wait", "mediavine", "mediavine-revenue", "money.example.com", at("16:14"),
      "failed", "mediavine_runs", "still-waiting", "incomplete-report");

    const { items } = await buildWallFeed(pg.call, DEPS);
    expect(items.filter(item => item.kind === "source-waiting")).toEqual([
      expect.objectContaining({ id: "mediavine_runs:still-waiting", asset: "money.example.com", tone: "neutral", count: 1 }),
    ]);
    expect(items).toContainEqual(expect.objectContaining({ id: "mediavine_runs:provider-error", kind: "source-failed", tone: "error" }));
    expect(items).toContainEqual(expect.objectContaining({ kind: "collected", text: "Mediavine · 2 of 3 products" }));
  });

  it("excludes archived noise before small source caps, including task and money reads", async () => {
    await pg.call.write(tx => tx.execute("UPDATE noticeos.assets SET status = 'retired' WHERE asset_id = $1", ["recipes.example.com"]));
    await storeAlerts(pg.call, [flag("codes.example.com", at("17:00"), "Active alert")]);
    await bookLedger(pg.call, [{ kind: "cost", asset: "recipes.example.com", period: "2026-09", family: "infra", amount_minor: 999,
      booking_state: "reconciled", recorded_at: at("19:00") }]);
    await writeResearch(pg.call, [{ asset: "medley.example.com", cost_usd: 0.1, bought_at: at("15:00") }]);
    await snapshot(pg.call, at("19:29"), {}, {}, {
      "recipes.example.com": [{ kind: "claimed", taskId: "md-new", title: "Archived claim", by: "codex", at: at("19:28") }],
      "codes.example.com": [{ kind: "claimed", taskId: "ac-new", title: "Active claim", by: "codex", at: at("19:27") }],
    });
    const read = (sql: string, params: SqlValue[]) => pg.call.read(tx => tx.query<{ asset: string }>(sql, params));
    expect((await read(FEED_FLAGS_FIRED_SQL, [SINCE, 1])).map(row => row.asset)).toEqual(["codes.example.com"]);
    expect((await read(FEED_TASKS_SQL, [SINCE, NOW.toISOString(), SINCE, 1])).map(row => row.asset)).toEqual(["medley.example.com"]);
    expect((await read(FEED_WORK_SQL, [SINCE, 1])).map(row => row.asset)).toEqual(["codes.example.com"]);
    expect((await read(FEED_DUMPS_SQL, [SINCE, SINCE, 1])).map(row => row.asset)).toEqual(["medley.example.com"]);
    expect((await read(FEED_RESEARCH_SQL, [SINCE, 1])).map(row => row.asset)).toEqual(["medley.example.com"]);
    expect((await read(FEED_LEDGER_SQL, [1, SINCE, 1])).map(row => row.asset)).toEqual(["os.example.com"]);
  });

  it("excludes archived events before folding source counts, money and task activity", async () => {
    await pg.call.write(tx => tx.execute("UPDATE noticeos.assets SET status = 'retired' WHERE asset_id = $1", ["recipes.example.com"]));
    const feed = await buildWallFeed(pg.call, DEPS);
    expect(feed.items.some(row => row.asset === "recipes.example.com" || row.site === "Recipes")).toBe(false);
    expect(feed.items.some(row => row.text.includes("Recipe cards") || row.text.includes("recipe card layout"))).toBe(false);
    expect(feed.items.find(row => row.kind === "revenue" && /reported/i.test(row.text))?.text).toBe("Reported $14.15 for Sep 21");
    expect(feed.items.some(row => row.text === "Google · 2 products, none failed")).toBe(true);
    expect(feed.items.some(row => row.kind === "task-filed" && row.site === "Medley")).toBe(true);
  });

  it("states every source once, newest first, inside the window only, keeping tasks named", async () => {
    const feed = await buildWallFeed(pg.call, DEPS);
    expect(feed.since).toBe(SINCE);
    expect(lines(feed.items)).toEqual([
      "19:24 task-done Recipes · Recipe cards load faster",
      "19:11 task-filed Medley · Catalog import skips closed stores",
      "18:59 collected - · Google · 3 products, none failed",
      "18:40 source-failed Codes · Analytics daily reports: access denied",
      "18:38 task-done Codes · Lookup page shows the local time",
      "18:15 insights Recipes · Recipe pages gained 40 clicks",
      "18:15 insights - · Insights refreshed for 2 products",
      "18:00 collected Medley · Bing · 1 product, none failed",
      "18:00 source-back Medley · Bing daily reports working again",
      "17:40 task-chosen Recipes · Pick the recipe card layout",
      "17:30 alert Recipes · Plans saved well below normal",
      "17:05 task-claimed Recipes · Recipe cards load faster",
      "16:15 revenue - · 2 products reported $55.25 for Sep 21",
      "16:14 collected - · Mediavine · 2 products, none failed",
      "16:14 source-waiting Money · Waiting for Sep 21 ad revenue",
      "16:00 resolved Medley · Catalog imports stalled",
      "15:30 cost Recipes · DataForSEO · $0.12 for 1 lookup",
      "15:02 collected - · DataForSEO · 2 products, none failed",
      "15:02 cost - · DataForSEO · $0.41 for 2 reports",
      "14:25 task-done System · Feed reads the store",
      "14:20 task-done System · Feed folds runs",
      "14:15 task-done Lantern · Score table loads",
      "14:10 task-closed System · Feed drops the old ticker",
      "14:00 source-failed Money · Product analytics reports: 1 report failed",
      "13:00 cost System · Booked $12.00 infra cost for September",
      "12:00 setting-saved - · Moved the feed to the right",
      "11:05 job-failed - · Backups failed",
      "11:00 collected Recipes · Product checks · 1 product, none failed",
      "10:00 report - · Nightly reports from 4 products",
      "03:00 change Medley · Checkout outage",
      "02:40 deployed System · New version abc1234def is live",
    ]);
    const restricted = await buildWallFeed(pg.call, { ...DEPS, hideBackups: true });
    expect(restricted.items).toEqual(feed.items.filter(item => item.kind !== "job-failed"));
    expect(new Set(feed.items.map((item) => item.kind))).toEqual(new Set(WALL_FEED_KINDS));
    const times = feed.items.map((item) => Date.parse(item.at));
    expect(times).toEqual([...times].sort((a, b) => b - a));
    expect(times.every((t) => t >= Date.parse(SINCE) && t <= NOW.getTime())).toBe(true);
    expect(new Set(feed.items.map((item) => item.id)).size).toBe(feed.items.length);
  });

  it("states a task filed inside the window once, as New task, named for its project's asset", async () => {
    const { items } = await buildWallFeed(pg.call, DEPS);
    const filed = items.filter((item) => item.kind === "task-filed");
    expect(filed).toEqual([
      {
        id: "task-filed:mn-7", at: at("19:11"), kind: "task-filed", label: "New task", asset: "medley.example.com",
        site: "Medley", text: "Catalog import skips closed stores", count: 1, tone: "neutral", task: "mn-7",
      },
    ]);
    await snapshot(pg.call, at("19:28"), {}, { "unknown.example.com": [["un-1", "Stray task", at("19:27")]] });
    const next = await buildWallFeed(pg.call, DEPS);
    expect(next.items[0]).toMatchObject({ kind: "task-filed", asset: null, site: null, text: "Stray task" });
  });

  it("names who filed a task and its model, and leaves a filing that names nobody as a plain New task", async () => {
    await snapshot(pg.call, at("19:28"), {}, {
      "medley.example.com": [
        ["mn-8", "Listings show opening hours", at("19:27"), "claude", "Opus 5.5"],
        ["mn-9", "Listings show delivery prices", at("19:26"), "Mara"],
        ["mn-7", "Catalog import skips closed stores", at("19:11")],
      ],
    });
    const { items } = await buildWallFeed(pg.call, DEPS);
    const filed = items.filter((item) => item.kind === "task-filed");
    expect(filed.map((item) => [item.id, item.label, item.who, item.model, item.text])).toEqual([
      ["task-filed:mn-8", "New task", "claude", "Opus 5.5", "Listings show opening hours"],
      ["task-filed:mn-9", "New task", "Mara", null, "Listings show delivery prices"],
      ["task-filed:mn-7", "New task", undefined, undefined, "Catalog import skips closed stores"],
    ]);
    expect("who" in filed[2]!).toBe(false);
  });

  it("gives every task line its task's id, so the line opens the task page, and no other line one", async () => {
    const { items } = await buildWallFeed(pg.call, DEPS);
    const lines = items.filter((item) => item.kind.startsWith("task-"));
    expect([...new Set(lines.map((item) => item.kind))]).toEqual(expect.arrayContaining(["task-done", "task-claimed", "task-filed"]));
    for (const item of lines) expect(item.task).toBe(item.id.split(":")[1]);
    expect(items.filter((item) => !item.kind.startsWith("task-") && "task" in item)).toEqual([]);
  });

  it("names who claimed and closed a task, with the model and the close's evidence", async () => {
    const { items } = await buildWallFeed(pg.call, DEPS);
    expect(items.find((item) => item.id === "task:md-1")).toMatchObject({
      kind: "task-done", who: "claude", model: "Opus 5.5", evidence: "Cards load in 0.8s · 3f2a91c",
    });
    expect(items.filter((item) => item.kind === "task-claimed").map((item) => [item.who, item.model, item.text])).toEqual([
      ["claude", "Opus 5.5", "Recipe cards load faster"],
    ]);
    // A task the board never listed as done still gets its named close.
    await snapshot(pg.call, at("19:28"), {}, {}, {
      "codes.example.com": [{ kind: "closed", taskId: "ac-2", title: "Codes export runs nightly", by: "codex", at: at("19:27") }],
    });
    const next = await buildWallFeed(pg.call, DEPS);
    expect(next.items[0]).toMatchObject({ id: "task:ac-2", kind: "task-done", site: "Codes", who: "codex", model: null });
  });

  it("labels a close where nothing shipped with its resolution's word, from the board's row or the named close", async () => {
    await snapshot(pg.call, at("19:28"), {
      "codes.example.com": [["ac-4", "Codes print view", at("19:26"), "wont-do"], ["ac-5", "Codes CSV export", at("19:25"), "duplicate"],
        ["ac-6", "Codes cache misses", at("19:24"), "cant-reproduce"], ["ac-7", "Codes time zone", at("19:22")]],
    }, {}, {
      "codes.example.com": [{ kind: "closed", taskId: "ac-8", title: "Codes legend", by: "Dana", at: at("19:27"), resolution: "already-handled" },
        { kind: "closed", taskId: "ac-5", title: "Codes CSV export", by: "codex", at: at("19:25"), resolution: "duplicate" },
        { kind: "closed", taskId: "ac-9", title: "Codes nightly run", by: "codex", at: at("19:23") }],
    });
    const { items } = await buildWallFeed(pg.call, DEPS);
    const lines = Object.fromEntries(items.filter((item) => /^task:ac-[4-9]$/.test(item.id)).map((item) => [item.id, [item.kind, item.label, item.tone, item.who ?? null]]));
    expect(lines).toEqual({
      "task:ac-4": ["task-closed", "Won't do", "neutral", null],
      "task:ac-5": ["task-closed", "Duplicate", "neutral", "codex"],
      "task:ac-6": ["task-closed", "Can't reproduce", "neutral", null],
      "task:ac-7": ["task-done", "Task done", "healthy", null],
      "task:ac-8": ["task-closed", "Already handled", "neutral", "Dana"],
      "task:ac-9": ["task-done", "Task done", "healthy", "codex"],
    });
  });

  it("draws a person's pick as a Chosen line with the person's name, the option and the task", async () => {
    const { items } = await buildWallFeed(pg.call, DEPS);
    expect(items.filter((item) => item.kind === "task-chosen")).toEqual([{
      id: `task-chosen:md-2:${at("17:40")}`, at: at("17:40"), kind: "task-chosen", label: "Chosen", asset: "recipes.example.com", site: "Recipes",
      text: "Pick the recipe card layout", count: 1, tone: "info", who: "Dana", model: null, evidence: null, choice: "(b) Two columns", task: "md-2",
    }]);
    // A pick the snapshot cannot name an option for draws no line.
    await snapshot(pg.call, at("19:28"), {}, {}, {
      "codes.example.com": [{ kind: "chosen", taskId: "ac-3", title: "Pick the export day", by: "Dana", at: at("19:27") }],
    });
    expect((await buildWallFeed(pg.call, DEPS)).items.some((item) => item.id.startsWith("task-chosen:ac-3"))).toBe(false);
  });

  it("keeps adjacent created and completed tasks individually named, once per event", async () => {
    const created: Record<string, [string, string, string][]> = {
      "medley.example.com": [
        ["mn-8", "Listings show opening hours", at("19:27")],
        ["mn-9", "Listings show delivery prices", at("19:26")],
      ],
    };
    const closed: Record<string, [string, string, string][]> = {
      "recipes.example.com": [["md-1", "Recipe cards load faster", at("19:24")]],
      "codes.example.com": [["ac-1", "Lookup page shows the local time", at("18:38")]],
    };
    await snapshot(pg.call, at("19:28"), closed, created);
    await snapshot(pg.call, at("19:29"), closed, created);
    const { items } = await buildWallFeed(pg.call, DEPS);
    expect(items.filter((item) => item.kind === "task-filed").map((item) => [item.text, item.count, item.asset])).toEqual([
      ["Listings show opening hours", 1, "medley.example.com"],
      ["Listings show delivery prices", 1, "medley.example.com"],
      ["Catalog import skips closed stores", 1, "medley.example.com"],
    ]);
    expect(items.filter((item) => item.kind === "task-done").map((item) => [item.text, item.count, item.asset])).toEqual([
      ["Recipe cards load faster", 1, "recipes.example.com"],
      ["Lookup page shows the local time", 1, "codes.example.com"],
      ["Feed reads the store", 1, "os.example.com"],
      ["Feed folds runs", 1, "os.example.com"],
      ["Score table loads", 1, "lantern.example.com"],
    ]);
  });

  it("states an OS deploy as Deployed, and a failed deploy and its rollback as their own lines", async () => {
    // The annotations the runner files from the host's deploy log, through the
    // same mapping it uses (scripts/os-deploy-events.mts).
    const failed = "a".repeat(40);
    const previous = "b".repeat(40);
    await storeChanges(pg.call, [
      { at: at("19:02"), action: "deploy", from: previous, to: failed, result: "failed" },
      { at: at("19:03"), action: "rollback", automatic: true, from: failed, to: previous, result: "healthy" },
      { at: at("19:20"), action: "deploy", from: previous, to: "c".repeat(40), result: "healthy" },
    ].map((record) => osDeployAnnotation(record, "os.example.com")!));
    const { items } = await buildWallFeed(pg.call, DEPS);
    const moves = items.filter((item) => item.asset === "os.example.com" && item.kind === "deployed");
    // The healthy deploy and the seed's 02:40 one are the OS's two successful
    // deploys since last night: one line. The failure and the rollback stay
    // their own lines.
    expect(moves.map((item) => [item.at.slice(11, 16), item.label, item.text, item.tone, item.count])).toEqual([
      ["19:20", "Deployed", "2 times since last night", "neutral", 2],
      ["19:03", "Rolled back", "The OS went back to the previous version", "neutral", 1],
      ["19:02", "Deploy failed", "An OS update did not come back healthy", "error", 1],
    ]);
    expect(moves.every((item) => item.site === "System")).toBe(true);
    expect(JSON.stringify(items)).not.toContain("ReindexOS");
  });

  it("states all the OS's deploys since last night as one line at the newest, and keeps an asset's own", async () => {
    // Four more OS deploys, each between other events, beside the seed's
    // 02:40 one; one before the window; two deploys of sites of their own.
    await storeChanges(pg.call, [
      ...([["04:00", "1"], ["12:30", "2"], ["16:05", "3"], ["19:26", "4"]] as const).map(([hhmm, commit]) =>
        osDeployAnnotation({ at: at(hhmm), action: "deploy", from: "0".repeat(40), to: commit.repeat(40), result: "healthy" }, "os.example.com")!),
      { asset: "os.example.com", at: at("00:30"), kind: "deploy", ref: "0123456789ab" },
      { asset: "medley.example.com", at: at("17:00"), kind: "deploy", ref: "aaaaaaaaaaaa" },
      { asset: "recipes.example.com", at: at("18:20"), kind: "deploy", ref: "bbbbbbbbbbbb" },
    ]);

    const { items } = await buildWallFeed(pg.call, DEPS);
    const deploys = items.filter((item) => item.kind === "deployed");
    expect(deploys.map((item) => [item.at.slice(11, 16), item.site, item.text, item.count])).toEqual([
      ["19:26", "System", "5 times since last night", 5],
      ["18:20", "Recipes", "New version bbbbbbbbbbbb is live", 1],
      ["17:00", "Medley", "New version aaaaaaaaaaaa is live", 1],
    ]);
    expect(items[0]).toMatchObject({ kind: "deployed", asset: "os.example.com", label: "Deployed", tone: "neutral", count: 5 });
    expect(items[1]!.text).toBe("Recipe cards load faster");
    expect(new Set(items.map((item) => item.id)).size).toBe(items.length);
  });

  it("folds counts, and never folds a failure into a success", async () => {
    const { items } = await buildWallFeed(pg.call, DEPS);
    const byText = (text: string) => items.find((item) => item.text === text)!;
    expect(byText("Feed reads the store")).toMatchObject({ count: 1, asset: "os.example.com", tone: "healthy", label: "Task done" });
    expect(byText("2 products reported $55.25 for Sep 21")).toMatchObject({ count: 2, tone: "revenue" });
    expect(byText("Nightly reports from 4 products")).toMatchObject({ count: 4, tone: "neutral" });
    // The failed Google run is its own line beside the Google collection, once
    // (its health transition and its run are one event).
    const failed = items.filter((item) => item.kind === "source-failed");
    expect(failed.map((item) => [item.site, item.tone, item.count])).toEqual([["Codes", "error", 1], ["Money", "error", 1]]);
    expect(items.filter((item) => item.kind === "collected").every((item) => item.tone === "neutral")).toBe(true);
    expect(byText("Recipe pages gained 40 clicks").label).toBe("New finding");
    expect(byText("Checkout outage").label).toBe("Incident");
    expect(byText("Plans saved well below normal").tone).toBe("warn");
  });

  it("retains up to 32 words of an individual task title while non-task summaries stay at twelve", async () => {
    const title = Array.from({ length: 40 }, (_, index) => `detail${index}`).join(" ");
    await snapshot(pg.call, at("19:28"), {}, {}, {
      "medley.example.com": [{ kind: "claimed", taskId: "mn-long", title, by: "codex", at: at("19:27") }],
    });
    const { items } = await buildWallFeed(pg.call, DEPS);
    const task = items.find(item => item.task === "mn-long")!;
    expect(task.text).toBe(feedSentence(title, WALL_FEED_TASK_MAX_WORDS));
    expect(feedWordCount(task.text)).toBe(32);
    expect(task.text).toContain("detail31");
    expect(task.text).not.toContain("detail32");
  });

  it("keeps non-task summaries concise and individual task titles bounded, naming each asset", async () => {
    await storeChanges(pg.call, [{
      asset: "medley.example.com", at: at("19:00"), kind: "external",
      note: "A very long note that goes on and on well past the twelve word budget for a line",
    }]);
    const { items } = await buildWallFeed(pg.call, DEPS);
    for (const item of items) {
      expect(feedWordCount(item.text), item.text).toBeLessThanOrEqual(item.task ? WALL_FEED_TASK_MAX_WORDS : 12);
      if (item.asset) expect(item.site).toBeTruthy();
    }
    const names = new Map([["recipes.example.com", "Recipes"], ["medley.example.com", "Medley"], ["codes.example.com", "Codes"], ["money.example.com", "Money"], ["os.example.com", "System"], ["lantern.example.com", "Lantern"]]);
    for (const item of items.filter((i) => i.asset)) expect(item.site).toBe(names.get(item.asset!));
  });

  it("names the asset search terms were proposed for, on its own line, and never the client that sent them", async () => {
    const proposal = { asset: "recipes.example.com", terms: ["dinner ideas"], reason: "Decide the title.", proposedAt: at("18:00") };
    const later = { ...proposal, asset: "medley.example.com" };
    await pg.store.inWorkspace(pg.workspaceId, async (tx) => {
      await tx.execute(
        `INSERT INTO noticeos.config_documents (workspace_id, document_key, body, version, updated_at, updated_by)
         VALUES ($1::uuid, 'serp-panel', '{}', 4, $2::timestamptz, 'operator')`, [tx.workspaceId, at("18:03")]);
      const changes: [unknown[], string | null, string][] = [
        [[proposeSearchTermsOp({}, "one", proposal)], "Proposed by the agent client 5d1c", at("18:01")],
        [[proposeSearchTermsOp({ proposals: { one: proposal } }, "two", later)], null, at("18:02")],
        [declineSearchTermsChange({ ...later, id: "two" }).ops, "Declined search terms", at("18:03")],
      ];
      for (const [index, [ops, reason, changedAt]] of changes.entries()) await tx.execute(
        `INSERT INTO noticeos.config_changes (workspace_id, document_key, ops, reason, actor, version_before, version_after, changed_at)
         VALUES ($1::uuid, 'serp-panel', $2::jsonb, $3, 'codex', $4, $5, $6::timestamptz)`,
        [tx.workspaceId, JSON.stringify(ops), reason, index + 1, index + 2, changedAt]);
    });
    const { items } = await buildWallFeed(pg.call, DEPS);
    expect(items.filter((item) => item.kind === "setting-saved" && item.at >= at("18:00")).map((item) => item.text)).toEqual([
      "Declined search terms", "Search terms proposed for medley.example.com", "Search terms proposed for recipes.example.com",
    ]);
  });

  it("honours a later since and a smaller limit, and never reaches before the window", async () => {
    const later = await buildWallFeed(pg.call, { ...DEPS, since: at("18:00") });
    expect(later.since).toBe(at("18:00"));
    expect(later.items.every((item) => item.at >= at("18:00"))).toBe(true);
    const earlier = await buildWallFeed(pg.call, { ...DEPS, since: "2026-09-01T00:00:00.000Z" });
    expect(earlier.since).toBe(SINCE);
    const three = await buildWallFeed(pg.call, { ...DEPS, limit: 3 });
    expect(three.items).toHaveLength(3);
    const capped = await buildWallFeed(pg.call, { ...DEPS, limit: 500 });
    expect(capped.limit).toBe(50);
  });
});

needsPostgres("buildWallFeed with independent stores", () => {
  it("counts products with the shared helper: one product, one of two, two of three", async () => {
    const collected = async (runs: [string, string, boolean][]) => {
      const store = await createTestStore();
      try {
        for (const [id] of runs) await asset(store, id, id);
        const pgStore = store.call;
        for (const [index, [id, time, ok]] of runs.entries()) await signalRun(pgStore, `g-${index}`, id, "ga4", at(time), ok);
        return (await buildWallFeed(pgStore, DEPS)).items.filter((item) => item.kind === "collected").map((item) => item.text);
      } finally {
        await store.close();
      }
    };
    expect(await collected([["a.example.com", "18:59", true]])).toEqual(["Google · 1 product, none failed"]);
    expect(await collected([["a.example.com", "18:59", true], ["b.example.com", "18:55", false]])).toEqual(["Google · 1 of 2 products"]);
    expect(await collected([["a.example.com", "18:59", true], ["b.example.com", "18:58", true], ["c.example.com", "18:55", false]]))
      .toEqual(["Google · 2 of 3 products"]);
  });

  it("keeps partial daily collection and archive failures visible on the same asset", async () => {
    const store = await createTestStore();
    try {
      const site = "example.com";
      await asset(store, site, "Example");
      const other = "second.example";
      await asset(store, other, "Second");
      await signalRun(store.call, "analytics-success", site, "ga4", at("19:19"));
      await signalRun(store.call, "search-failure", site, "gsc", at("19:18"), false);
      await writeArchiveRuns(store.call, [
        dump("archive-success", site, "ga4", at("19:17"), 0),
        dump("archive-failure-1", site, "gsc", at("19:16"), 0, false),
        dump("archive-failure-2", other, "gsc", at("19:15"), 0, false),
      ]);
      const { items } = await buildWallFeed(store.call, DEPS);
      expect(items.filter(item => item.kind === "collected")).toMatchObject([
        { count: 1, text: expect.stringMatching(/^Google · .*1 with failures/u) },
        { count: 1, text: expect.stringMatching(/^Google archives · .*1 partial.*1 failed/u) },
      ]);
      expect(items.filter(item => item.kind === "source-failed")).toMatchObject([
        { count: 1, asset: site, text: expect.stringContaining("Search Console") },
        { count: 2, asset: null, text: "Search Console report archive: 2 reports failed", site: "Example and Second" },
      ]);
    } finally { await store.close(); }
  });

  it("an empty store is an empty feed, not an invented one", async () => {
    const emptyPg = await createTestStore();
    try {
      const feed = await buildWallFeed(emptyPg.call, DEPS);
      expect(feed.items).toEqual([]);
      expect(feed.since).toBe(SINCE);
    } finally {
      await emptyPg.close();
    }
  });
});

describe("the feed's reads are bounded", () => {
  it.skipIf(unavailable !== null)("keeps new task events after repeated older photographs exceed the source cap", async () => {
    const pg = await createTestStore();
    try {
      await asset(pg, "os.example.com", "NoticeOS", 1);
      const older = Array.from({ length: 8 }, (_, i): [string, string, string] =>
        [`ro-old-${i}`, `Original task ${i}`, at("01:10")]);
      for (let i = 0; i < 40; i++) {
        await snapshot(pg.call, new Date(Date.parse(at("01:15")) + i * 15 * 60_000).toISOString(),
          { "os.example.com": older }, { "os.example.com": older });
      }
      await snapshot(pg.call, at("19:29"), {
        "os.example.com": [["ro-new", "Fresh completion", at("19:28")], ["ro-old-0", "Later edited title", at("01:10")]],
      }, { "os.example.com": [["ro-new", "Fresh filing", at("19:27")]] });
      const rows = await pg.call.read(tx => tx.query<{ list: string; id: string; title: string }>(
        FEED_TASKS_SQL, [SINCE, NOW.toISOString(), SINCE, 500]));
      expect(rows).toHaveLength(18);
      expect(rows.slice(0, 2).map(row => [row.list, row.id])).toEqual([
        ["recentlyClosed", "ro-new"], ["recentlyCreated", "ro-new"],
      ]);
      expect(rows.find(row => row.list === "recentlyClosed" && row.id === "ro-old-0")?.title).toBe("Original task 0");
      const feed = await buildWallFeed(pg.call, DEPS);
      expect(feed.items.slice(0, 2).map(item => item.id)).toEqual(["task:ro-new", "task-filed:ro-new"]);
    } finally { await pg.close(); }
  });

  it.skipIf(unavailable !== null)("applies the unchanged cap to the newest distinct task events", async () => {
    const pg = await createTestStore();
    try {
      const tasks = Array.from({ length: 8 }, (_, i): [string, string, string] =>
        [`ro-${i}`, `Task ${i}`, at(`19:${String(i + 10).padStart(2, "0")}`)]);
      await snapshot(pg.call, at("19:20"), { "os.example.com": tasks });
      await snapshot(pg.call, at("19:29"), { "os.example.com": tasks });
      const rows = await pg.call.read(tx => tx.query<{ id: string }>(
        FEED_TASKS_SQL, [SINCE, NOW.toISOString(), SINCE, 3]));
      expect(rows.map(row => row.id)).toEqual(["ro-7", "ro-6", "ro-5"]);
    } finally { await pg.close(); }
  });

  it.skipIf(unavailable !== null)("runs a fixed set of statements, each capped by LIMIT or by the asset registry", async () => {
    const ctx = await createTestStore();
    await seed(ctx);
    const pg = ctx;
    await seedMoney(pg.call);
    await seedAlertsAndReports(pg.call);
    await seedSignalRuns(pg.call);
    await seedProviderReports(pg.call);
    const stored: string[] = [];
    try {
      await buildWallFeed(recordingStore(pg.call, stored), DEPS);
    } finally {
      await pg.close();
    }
    expect(stored).toHaveLength(21);
    // Per asset, at most one row per integration or two analyses: bounded by
    // the registry, not the history.
    const registryBound = new Set([FEED_SIGNAL_LATEST_SQL, FEED_INSIGHTS_SQL]);
    for (const sql of stored) {
      if (!registryBound.has(sql) && !/FROM noticeos\.assets\b[\s\S]*ORDER BY list_position/.test(sql)) expect(sql, sql).toMatch(/LIMIT \$\d+\s*$/);
    }
    for (const sql of [FEED_CONFIG_SQL, FEED_HEALTH_SQL, FEED_SIGNAL_FAILURES_SQL, FEED_SIGNAL_LATEST_SQL, FEED_MEDIAVINE_RUNS_SQL, FEED_REVENUE_SQL,
      FEED_LEDGER_SQL, FEED_HYGIENE_SQL, FEED_FLAGS_FIRED_SQL, FEED_FLAGS_RESOLVED_SQL, FEED_PULSES_SQL, FEED_JOBS_SQL, FEED_JOB_SUCCESSES_SQL, FEED_SOURCE_STATE_SQL, FEED_TASKS_SQL,
      FEED_ANNOTATIONS_SQL, FEED_DUMPS_SQL, FEED_RESEARCH_SQL, FEED_INSIGHTS_SQL, FEED_WORK_SQL]) {
      expect(stored).toContain(sql);
    }
  });

  it.skipIf(unavailable !== null)("reads settings saved and sources' transitions through their time indexes on Postgres", async () => {
    const pg = await createTestStore();
    try {
      const [config, transitions] = await pg.store.inWorkspace(pg.workspaceId, async (tx) => {
        // An empty table is cheapest to scan; forbidding that shows the plan
        // the index offers once the history grows.
        await tx.query("SELECT set_config('enable_seqscan', 'off', true)");
        return [
          await tx.query<{ "QUERY PLAN": string }>(`EXPLAIN ${FEED_CONFIG_SQL}`, [SINCE, 500]),
          await tx.query<{ "QUERY PLAN": string }>(`EXPLAIN ${FEED_HEALTH_SQL}`, [SINCE, 500]),
        ];
      }, { readOnly: true });
      expect(config.map((row) => row["QUERY PLAN"]).join("\n")).toMatch(/Index (Only )?Scan using config_changes_document/);
      // The newest transitions since the window opened, down the recorded-time index.
      expect(transitions.map((row) => row["QUERY PLAN"]).join("\n")).toMatch(/Index Scan Backward using integration_health_events_recorded/);
    } finally {
      await pg.close();
    }
  });

  it.skipIf(unavailable !== null)("seeks each asset's Mediavine attempts, its revenue figures and the ledger's newest numbers on Postgres", async () => {
    const pg = await createTestStore();
    try {
      const explain = (sql: string, params: SqlValue[]) => pg.store.inWorkspace(pg.workspaceId, async (tx) => {
        await tx.query("SELECT set_config('enable_seqscan', 'off', true)");
        return (await tx.query<{ "QUERY PLAN": string }>(`EXPLAIN ${sql}`, params)).map((row) => row["QUERY PLAN"]).join("\n");
      }, { readOnly: true });
      const mediavine = await explain(FEED_MEDIAVINE_RUNS_SQL, [SINCE, 500]);
      expect(mediavine).toMatch(/Index (Only )?Scan using mediavine_runs_asset on mediavine_runs m/);
      const revenue = await explain(FEED_REVENUE_SQL, [SINCE, 500]);
      expect(revenue).toMatch(/Index (Only )?Scan (Backward )?using revenue_observations_recorded on revenue_observations o/);
      const ledger = await explain(FEED_LEDGER_SQL, [500, SINCE, 500]);
      expect(ledger).toMatch(/Index Scan Backward using ledger_entries_workspace_id_entry_number_key on ledger_entries/);
      for (const plan of [mediavine, revenue, ledger]) {
        expect(plan).not.toMatch(/Seq Scan on (mediavine|ledger|revenue)/);
      }
    } finally {
      await pg.close();
    }
  });

  it.skipIf(unavailable !== null)("reads each asset's checks since the window's first day through its (asset, check, day) index on Postgres", async () => {
    const pg = await createTestStore();
    try {
      const plan = await pg.store.inWorkspace(pg.workspaceId, async (tx) => {
        await tx.query("SELECT set_config('enable_seqscan', 'off', true)");
        return tx.query<{ "QUERY PLAN": string }>(`EXPLAIN ${FEED_HYGIENE_SQL}`, [SINCE.slice(0, 10), SINCE, 500]);
      }, { readOnly: true });
      const text = plan.map((row) => row["QUERY PLAN"]).join("\n");
      expect(text).toMatch(/Index Scan using hygiene_checks_workspace_id_asset_id_check_id_observed_on_key on hygiene_checks h/);
      expect(text).not.toMatch(/Seq Scan on hygiene_checks/);
    } finally {
      await pg.close();
    }
  });

  it.skipIf(unavailable !== null)("reads the window's failed jobs through the job-run record's start index on Postgres", async () => {
    const pg = await createTestStore();
    try {
      const plan = await pg.store.inWorkspace(pg.workspaceId, async (tx) => {
        await tx.query("SELECT set_config('enable_seqscan', 'off', true)");
        const names = [["cron 0 4 * * *"], ["hygiene"]];
        return [
          ...await tx.query<{ "QUERY PLAN": string }>(`EXPLAIN ${FEED_JOBS_SQL}`, [SINCE, SINCE, ...names, 500]),
          ...await tx.query<{ "QUERY PLAN": string }>(`EXPLAIN ${FEED_JOB_SUCCESSES_SQL}`, [SINCE, SINCE, ...names, "manual", 500]),
        ];
      }, { readOnly: true });
      const text = plan.map((row) => row["QUERY PLAN"]).join("\n");
      expect(text).not.toMatch(/Seq Scan on hosted_job/);
      expect(text).toMatch(/Index Scan using job_runs_started on job_runs j|Bitmap Index Scan on job_runs_started/);
      expect(text).not.toMatch(/Seq Scan on job_runs/);
    } finally {
      await pg.close();
    }
  });

  it.skipIf(unavailable !== null)("reads the photograph in force at each quarter hour, and the newest one's workers, through the capture-time index on Postgres", async () => {
    const pg = await createTestStore();
    try {
      const [plan, work] = await pg.store.inWorkspace(pg.workspaceId, async (tx) => {
        await tx.query("SELECT set_config('enable_seqscan', 'off', true)");
        return [
          await tx.query<{ "QUERY PLAN": string }>(`EXPLAIN ${FEED_TASKS_SQL}`, [SINCE, NOW.toISOString(), SINCE, 500]),
          await tx.query<{ "QUERY PLAN": string }>(`EXPLAIN ${FEED_WORK_SQL}`, [SINCE, 500]),
        ];
      }, { readOnly: true });
      const text = plan.map((row) => row["QUERY PLAN"]).join("\n");
      expect(text).toMatch(/Index (Only )?Scan using task_snapshots_captured on task_snapshots s/);
      expect(text).not.toMatch(/Seq Scan on task_snapshots/);
      const newest = work.map((row) => row["QUERY PLAN"]).join("\n");
      expect(newest).toMatch(/Index (Only )?Scan using task_snapshots_captured/);
      expect(newest).not.toMatch(/Seq Scan on task_snapshots/);
    } finally {
      await pg.close();
    }
  });

  it.skipIf(unavailable !== null)("reads the paid reports and lookups and the insights through their indexes on Postgres", async () => {
    // Postgres plans a table it has never analyzed by its size on disk, so
    // each holds a history from before the window.
    const ctx = await createTestStore();
    await seed(ctx);
    const pg = ctx;
    try {
      const before = Date.parse(SINCE) - 86_400_000;
      const instant = (n: number) => new Date(before - n * 3_600_000).toISOString();
      await writeArchiveRuns(pg.call, Array.from({ length: 3000 }, (_, n) =>
        dump(`h-${n}`, "recipes.example.com", ["dataforseo", "ga4", "gsc"][n % 3]!, instant(n), 0.01)));
      await writeResearch(pg.call, Array.from({ length: 300 }, (_, n) => ({
        asset: "recipes.example.com", cost_usd: 0.01, bought_at: instant(n),
      })));
      await writeInsightSnapshots(pg.call, Array.from({ length: 300 }, (_, n) =>
        insight(`h-${n}`, "recipes.example.com", instant(n), [["k", "Steady"]])));
      const explain = (sql: string, params: SqlValue[]) => pg.store.inWorkspace(pg.workspaceId, async (tx) => {
        await tx.query("SELECT set_config('enable_seqscan', 'off', true)");
        return (await tx.query<{ "QUERY PLAN": string }>(`EXPLAIN ${sql}`, params)).map((row) => row["QUERY PLAN"]).join("\n");
      }, { readOnly: true });
      const dumps = await explain(FEED_DUMPS_SQL, [SINCE, SINCE, 500]);
      // Both indexes bound a lane by the collection window; archive joins can change the cheaper choice.
      expect(dumps).toMatch(/Index Scan using archive_runs_(?:spend|finished) on archive_runs r [^\n]*\n\s+Index Cond: \([^\n]*\(integration = "\*VALUES\*"\.column1\) AND \((?:requested_at|finished_at) >= /);
      expect(dumps).not.toMatch(/Seq Scan|Bitmap/);
      const research = await explain(FEED_RESEARCH_SQL, [SINCE, 500]);
      expect(research).toMatch(/Index Scan Backward using research_log_spend on research_log r [^\n]*\n\s+Index Cond: \([^\n]*\(bought_at >= /);
      expect(research).not.toMatch(/Seq Scan/);
      const insights = await explain(FEED_INSIGHTS_SQL, [SINCE]);
      expect(insights).toMatch(/Index Only Scan using asset_insight_snapshots_latest on asset_insight_snapshots n [^\n]*\n\s+Index Cond: \(\(workspace_id = a\.workspace_id\) AND \(asset_id = a\.asset_id\)/);
      expect(insights).toMatch(/Index Scan using asset_insight_snapshots_latest on asset_insight_snapshots q [^\n]*\n\s+Index Cond: \(\(workspace_id = a\.workspace_id\) AND \(asset_id = a\.asset_id\)\)/);
      expect(insights).not.toMatch(/Seq Scan on asset_insight_snapshots/);
    } finally {
      await pg.close();
    }
  });

  it.skipIf(unavailable !== null)("reads each asset's collection runs through its (asset, lane, finish) index on Postgres", async () => {
    // Use this fixture's real statistics; disabling table scans checks the
    // indexed path without manufacturing years of unrelated collection runs.
    const ctx = await createTestStore();
    await seed(ctx);
    const pg = ctx;
    try {
      await pg.analyze();
      for (const [sql, params] of [[FEED_SIGNAL_FAILURES_SQL, [SINCE, 500]], [FEED_SIGNAL_LATEST_SQL, [SINCE]]] as const) {
        const plan = await pg.call.read(async (tx) => {
          await tx.query("SELECT set_config('enable_seqscan', 'off', true)");
          return tx.query<{ "QUERY PLAN": string }>(`EXPLAIN ${sql}`, params);
        });
        const text = plan.map((row) => row["QUERY PLAN"]).join("\n");
        expect(text, sql).not.toMatch(/Seq Scan on signal_runs/);
        expect(text, sql).toMatch(/Index Scan using signal_runs_latest on signal_runs r\b[^\n]*\n\s+Index Cond: \(\(workspace_id = a\.workspace_id\) AND \(asset_id = a\.asset_id\) AND \(integration = "\*VALUES\*"\.column1\) AND \(finished_at >= /);
      }
    } finally {
      await pg.close();
    }
  });
});

// Each site's alerts and reports are read through its own (site, time) index.
needsPostgres("the alerts and reports reads on Postgres", () => {
  it("each seeks its asset's own (asset, time) range", async () => {
    const pg = await createTestStore();
    try {
      const plan = (sql: string) =>
        pg.store.inWorkspace(pg.workspaceId, async (tx) => {
          // Empty tables are cheapest to scan; forbidding that shows the plan
          // the indexes offer once the history grows.
          await tx.query("SELECT set_config('enable_seqscan', 'off', true)");
          const rows = await tx.query<{ "QUERY PLAN": string }>(`EXPLAIN ${sql}`, [SINCE, 500]);
          return rows.map((row) => row["QUERY PLAN"]).join("\n");
        }, { readOnly: true });
      // The index, then its condition: the site and the time, both.
      const seek = (index: string, table: string, time: string) =>
        new RegExp(`Index (Only )?Scan (Backward )?using ${index} on ${table}\\s.*\\n\\s+Index Cond: \\(\\(workspace_id = a\\.workspace_id\\) AND \\(asset_id = a\\.asset_id\\) AND \\(${time} >= `);
      const fired = await plan(FEED_FLAGS_FIRED_SQL);
      expect(fired).toMatch(seek("flags_asset_fired", "flags f", "fired_at"));
      expect(fired).not.toMatch(/Seq Scan/);
      const resolved = await plan(FEED_FLAGS_RESOLVED_SQL);
      // The settled time as a CASE (`settledAtSql`): a COALESCE bound would
      // wait behind the workspace policy and seek nothing.
      expect(resolved).toMatch(seek(
        "flags_asset_settled",
        "flags f",
        "CASE WHEN \\(resolved_at IS NOT NULL\\) THEN resolved_at WHEN \\(disposition_at IS NOT NULL\\) THEN disposition_at ELSE fired_at END",
      ));
      expect(resolved).not.toMatch(/Seq Scan/);
      const reports = await plan(FEED_PULSES_SQL);
      expect(reports).toMatch(seek("pulses_received", "pulses p", "received_at"));
      expect(reports).not.toMatch(/Seq Scan/);
      // The deploys and changes.
      const changes = await plan(FEED_ANNOTATIONS_SQL);
      expect(changes).toMatch(seek("annotations_asset_at", "annotations c", "at"));
      expect(changes).not.toMatch(/Seq Scan/);
    } finally {
      await pg.close();
    }
  });
});

needsPostgres("GET /api/wall/feed", () => {
  it("answers GET with the feed, and refuses anything else", async () => {
    const ctx = await createTestStore();
    await seed(ctx);
    const pg = ctx;
    await seedAlertsAndReports(pg.call);
    await seedSignalRuns(pg.call);
    await seedProviderReports(pg.call);
    try {
      const url = new URL("http://tower.test/api/wall/feed?limit=2");
      const ok = await handleWallFeedRequest(new Request(url), url, pg.call, DEPS);
      expect(ok.status).toBe(200);
      const body = (await ok.json()) as { items: WallFeedItem[]; since: string };
      expect(body.items).toHaveLength(2);
      expect(body.since).toBe(SINCE);
      const post = await handleWallFeedRequest(new Request(url, { method: "POST" }), url, pg.call, DEPS);
      expect(post.status).toBe(405);
    } finally {
      await pg.close();
    }
  });
});
