// @vitest-environment node
//
// What the Wall says when collection or a job fails: each failure once, with
// its site, marked when the same site's same source works again. The rows are
// the ones the two runners write: a customer server's run per site, and a
// standalone installation's one run for every site.

import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MANUAL_RUN_DETAIL } from "@noticeos/contract";
import { customerJobSubject, type CustomerArchive } from "../../../scripts/customer-collection.mjs";
import { ALL_SCHEDULED_JOBS, jobRunName } from "../../../scripts/scheduled-jobs.mjs";
import { feedWordCount } from "../shared/wall-feed";
import { buildWallFeed } from "../worker/wall-feed";
import { reportedFailures } from "../worker/wall-failures";
import { writeSignalRun } from "./collected-metrics";
import { createTestStore, postgresUnavailable, type TestStore } from "./postgres-store";
import { writeArchiveRuns } from "./provider-reports";
import { addSites } from "./sites";

const NOW = new Date("2026-09-22T19:30:00.000Z");
const at = (time: string) => `2026-09-22T${time.length === 5 ? `${time}:00` : time}.000Z`;
const ALPHA = "alpha.example.com";
const BETA = "beta.example.com";
const plus = (iso: string, seconds: number) => new Date(Date.parse(iso) + seconds * 1000).toISOString();

describe("how many failures a run reported", () => {
  it.each([
    ["6 collections failed.", 6],
    ["retry after a failed firing · 2 Mediavine syncs failed; 1 completed.", 2],
    ["1 AdSense reports collected, 3 failed.", 3],
    ["2 Stripe collections failed. Stripe could not be reached.", 2],
    ["Mercury collection failed; saved bank data was retained.", 1],
    ["A workflow step failed. Check service logs for details.", null],
    ["HTTP 500", null],
    [null, null],
  ])("%s", (detail, count) => {
    expect(reportedFailures({ detail, summary: null })).toBe(count);
  });

  it("believes a customer server's run only when it finished and said so", () => {
    expect(reportedFailures({ detail: "hosted:exhausted", summary: "1 collection failed." })).toBe(1);
    expect(reportedFailures({ detail: "hosted:exhausted", summary: "This step failed." })).toBeNull();
    expect(reportedFailures({ detail: "hosted:uncertain", summary: "1 collection failed." })).toBeNull();
  });
});

describe.skipIf(postgresUnavailable() !== null)("failures on the Wall", () => {
  let pg: TestStore;
  beforeEach(async () => {
    pg = await createTestStore();
    await addSites(pg, [[ALPHA, "Alpha"], [BETA, "Beta"]].map(([id, displayName]) =>
      ({ id: id!, displayName: displayName!, status: "live", senseOnly: 0, isOs: 0, createdAt: "2026-01-01T00:00:00.000Z" })));
  });
  afterEach(() => pg.close());

  const signal = (id: string, asset: string, finishedAt: string, ok: boolean, integration: "ga4" | "gsc" = "ga4") =>
    writeSignalRun(pg.call, {
      id, asset, integration, credentialRef: "cred", propertyRef: "prop", finishedAt, status: ok ? "success" : "error",
      windowStart: "2026-09-01", windowEnd: "2026-09-21", providerRows: 0, observationCount: 0,
      errorCode: ok ? null : "timeout", errorMessage: ok ? null : "failed",
    });
  const archive = (id: string, asset: string, integration: string, report: string, finishedAt: string, ok: boolean) => ({
    id, asset, integration, report, credential_ref: "cred", property_ref: "prop", report_date: "2026-09-21", finished_at: finishedAt,
    status: ok ? "success" as const : "error" as const, provider_rows: 1, request_count: 1, object_key: `obj/${id}`, object_bytes: 10,
    error_code: "timeout", error_message: "failed", provider_cost_usd: 0,
  });

  /** A source's transition; targets are one per (capability, site, connection). */
  async function event(id: string, provider: string, capability: string, asset: string | null, recordedAt: string,
    kind: "failed" | "recovered", failureKind = "network", evidence: [string, string] = ["live", id], revision = "rev"): Promise<string> {
    return pg.call.write(async (tx) => {
      const key = [tx.workspaceId, provider, capability, asset, revision];
      await tx.execute(
        `INSERT INTO noticeos.capability_targets (workspace_id, provider, connection_revision, capability, asset_id, target_id, family)
         VALUES ($1, $2, $5, $3, $4, 'target', '') ON CONFLICT DO NOTHING`, key);
      const [target] = await tx.query<{ seq: string }>(
        `SELECT target_seq::text AS seq FROM noticeos.capability_targets
          WHERE workspace_id = $1 AND provider = $2 AND capability = $3 AND asset_id = $4 AND connection_revision = $5`, key);
      const failure = kind === "failed" ? failureKind : null;
      await tx.execute(
        `INSERT INTO noticeos.integration_health_events (workspace_id, event_id, target_seq, attempt_id, started_at, recorded_at,
           kind, failure_kind, safe_code, evidence_source, evidence_id)
         VALUES ($1, $2, $3::bigint, $2, $4::timestamptz, $4::timestamptz, $5, $6, $6, $7, $8)`,
        [tx.workspaceId, id, target!.seq, recordedAt, kind, failure, ...evidence]);
      return target!.seq;
    });
  }
  /** The latest attempt of a source, as the health record keeps it. */
  const state = (seq: string, finishedAt: string, failureKind: string | null, lastSuccess: string | null) => pg.call.write((tx) => tx.execute(
    `INSERT INTO noticeos.integration_capability_state (workspace_id, target_seq, attempt_id, started_at, finished_at, outcome, failure_kind, safe_code,
       last_success_started_at, last_success_finished_at, evidence_source, evidence_id)
     VALUES ($1, $2::bigint, 'latest', $3::timestamptz, $3::timestamptz, $4, $5, $5, $6::timestamptz, $6::timestamptz, 'live', 'latest')`,
    [tx.workspaceId, seq, finishedAt, failureKind ? "failure" : "success", failureKind, lastSuccess]));

  const nameOf = (id: string) => jobRunName(ALL_SCHEDULED_JOBS.find((job) => job.id === id)!);
  const homeRun = (id: string, startedAt: string, outcome: "ran" | "failed", detail: string | null = null, seconds = 30) => pg.call.write((tx) => tx.execute(
    `INSERT INTO noticeos.job_runs (workspace_id, job, started_at, finished_at, outcome, detail, recorded_at)
     VALUES ($1, $2, $3::timestamptz, $4::timestamptz, $5, $6, $4::timestamptz)`,
    [tx.workspaceId, nameOf(id), startedAt, plus(startedAt, seconds), outcome, detail]));
  /** A customer server's run of one site, in its journal and in the job record. */
  async function siteRun(id: string, asset: string | null, startedAt: string, result: "succeeded" | "exhausted" | "uncertain",
    summary = "1 collection failed.", target?: CustomerArchive): Promise<void> {
    const subject = asset === null ? "workspace" : createHash("sha256").update(customerJobSubject(asset, target)).digest("hex");
    const occurrence = `${startedAt}/${subject}`;
    const finishedAt = plus(startedAt, 30);
    const steps = result === "succeeded" ? { collect: { state: "succeeded", attempt: 1 } } : { collect: { state: "failed", attempt: 1, summary } };
    await pg.call.write(async (tx) => {
      await tx.execute(
        `INSERT INTO noticeos.hosted_job_occurrences (workspace_id, lane, occurrence, service_id, definition_hash, input_hash, state, attempt,
           lease_id, lease_expires_at, steps)
         VALUES ($1, $2, $3, $4::uuid, $5, $5, $6, 1, $4::uuid, $7::timestamptz, $8::jsonb)`,
        [tx.workspaceId, id, occurrence, randomUUID(), "0".repeat(64), result, finishedAt, JSON.stringify(steps)]);
      await tx.execute(
        `INSERT INTO noticeos.hosted_job_attempts (workspace_id, lane, occurrence, attempt, lease_id, state, started_at, finished_at)
         VALUES ($1, $2, $3, 1, $4::uuid, $5, $6::timestamptz, $7::timestamptz)`,
        [tx.workspaceId, id, occurrence, randomUUID(), result, startedAt, finishedAt]);
    });
    await homeRun(id, startedAt, result === "succeeded" ? "ran" : "failed", `hosted:${result}`);
  }

  /** The failure and recovery lines, newest first: label, site and text. */
  async function lines(): Promise<string[]> {
    const { items } = await buildWallFeed(pg.call, { now: NOW, osTimeZone: "America/Los_Angeles" });
    const own = items.filter((item) => ["source-failed", "source-back", "job-failed"].includes(item.kind));
    for (const item of own) expect(feedWordCount(item.text), item.text).toBeLessThanOrEqual(12);
    return own.map((item) => `${item.label} · ${item.site ?? "-"} · ${item.text}`);
  }

  it("states one site's failed read once, with its site and reason, on a customer server", async () => {
    await signal("a-1", ALPHA, at("18:00:10"), false);
    await event("e-1", "google", "ga4-daily", ALPHA, at("18:00:10"), "failed", "network", ["signal_runs", "a-1"]);
    await siteRun("counters", ALPHA, at("18:00"), "exhausted");
    await siteRun("counters", BETA, at("18:01"), "succeeded");
    expect(await lines()).toEqual(["Source failed · Alpha · Analytics daily reports: network error"]);
  });

  it("states it once on a standalone installation, whose one run covers every site", async () => {
    await signal("a-1", ALPHA, at("18:00:10"), false);
    await event("e-1", "google", "ga4-daily", ALPHA, at("18:00:10"), "failed", "network", ["signal_runs", "a-1"]);
    await signal("b-1", BETA, at("18:00:12"), true);
    await homeRun("counters", at("18:00"), "failed", "1 collection failed.");
    expect(await lines()).toEqual(["Source failed · Alpha · Analytics daily reports: network error"]);
  });

  it("marks a failure recovered by the same site's next success, and never by another site's or another source's", async () => {
    await signal("a-1", ALPHA, at("17:00:10"), false);
    await event("e-1", "google", "ga4-daily", ALPHA, at("17:00:10"), "failed", "network", ["signal_runs", "a-1"]);
    await signal("b-1", BETA, at("18:00:10"), true);
    await signal("a-search", ALPHA, at("18:00:11"), true, "gsc");
    expect(await lines()).toEqual(["Source failed · Alpha · Analytics daily reports: network error"]);

    await signal("a-2", ALPHA, at("18:30"), true);
    await event("e-2", "google", "ga4-daily", ALPHA, at("18:30"), "recovered", "network", ["signal_runs", "a-2"]);
    expect(await lines()).toEqual(["Recovered · Alpha · Analytics daily reports: network error, now working"]);
  });

  it("keeps a repeated failure one line, still saying why", async () => {
    await signal("a-1", ALPHA, at("16:00"), false);
    await event("e-1", "google", "ga4-daily", ALPHA, at("16:00"), "failed", "access", ["signal_runs", "a-1"]);
    await signal("a-2", ALPHA, at("17:00"), false);
    await signal("a-3", ALPHA, at("18:00"), false);
    expect(await lines()).toEqual(["Source failed · Alpha · Analytics daily reports: access denied"]);
  });

  it("gives a failure kind it has no words for a readable line", async () => {
    await signal("a-1", ALPHA, at("16:00"), false);
    expect(await lines()).toEqual(["Source failed · Alpha · Analytics daily reports failed"]);
  });

  it("reads one source's six failed archive reports as one source with six reports, and marks them once all work", async () => {
    const reports = ["one", "two", "three", "four", "five", "six"];
    await writeArchiveRuns(pg.call, reports.map((report, n) => archive(`f-${n}`, ALPHA, "bing-webmaster", report, at(`12:15:0${n}`), false)));
    await siteRun("signal-dumps", ALPHA, at("12:15"), "exhausted", "6 collections failed.", { provider: "bing-webmaster" });
    expect(await lines()).toEqual(["Source failed · Alpha · Bing report archive: 6 reports failed"]);

    await writeArchiveRuns(pg.call, reports.map((report, n) => archive(`s-${n}`, ALPHA, "bing-webmaster", report, at(`13:15:0${n}`), true)));
    expect(await lines()).toEqual(["Recovered · Alpha · Bing report archive: 6 reports failed, now working"]);
  });

  it("states a run whose one report failed for two days by its source alone", async () => {
    await writeArchiveRuns(pg.call, [
      archive("d-1", ALPHA, "ga4", "events", at("12:15:01"), false),
      { ...archive("d-2", ALPHA, "ga4", "events", at("12:15:02"), false), report_date: "2026-09-20" },
    ]);
    await siteRun("signal-dumps", ALPHA, at("12:15"), "exhausted", "2 collections failed.", { provider: "ga4", report: "events" });
    expect(await lines()).toEqual([expect.stringMatching(/^Source failed · Alpha · .*: 1 report failed$/)]);
  });

  it("does not take a report that arrived cut short as a recovery, nor as a failure its run counted", async () => {
    await writeArchiveRuns(pg.call, [
      archive("i-1", ALPHA, "ga4", "events", at("12:15:01"), false),
      { ...archive("i-2", ALPHA, "ga4", "events", at("13:15:01"), true), provider_truncated: true },
    ]);
    expect(await lines()).toEqual([expect.stringMatching(/^Source failed · Alpha · .*: 1 report failed$/)]);
    await siteRun("signal-dumps", ALPHA, at("13:15"), "exhausted", "1 collection failed.", { provider: "ga4", report: "events" });
    expect((await lines()).filter((line) => line.startsWith("Job failed"))).toHaveLength(1);

    await writeArchiveRuns(pg.call, [archive("i-3", ALPHA, "ga4", "events", at("14:15:01"), true)]);
    expect((await lines()).filter((line) => line.startsWith("Source failed"))).toEqual([]);
  });

  it("does not let an incomplete report known only by its health record explain a job failure", async () => {
    await event("lost", "bing-webmaster", "bing-archive", ALPHA, at("13:15:01"), "failed", "incomplete-report", ["archive_runs", "not-read"]);
    await siteRun("signal-dumps", ALPHA, at("13:15"), "exhausted", "1 collection failed.", { provider: "bing-webmaster" });
    expect((await lines()).filter((line) => line.startsWith("Job failed"))).toHaveLength(1);
  });

  it("takes a report that always stops at its own depth as a recovery", async () => {
    await writeArchiveRuns(pg.call, [
      archive("p-1", ALPHA, "posthog", "exceptions", at("12:15:01"), false),
      { ...archive("p-2", ALPHA, "posthog", "exceptions", at("13:15:01"), true), provider_truncated: true },
    ]);
    expect(await lines()).toEqual([expect.stringMatching(/^Recovered · Alpha · .*, now working$/)]);
  });

  it("keeps a job whose failure only a source it no longer reads could explain", async () => {
    for (const [provider, capability, job] of [["adsense", "adsense-revenue", "adsense"], ["google", "ga4-realtime", "ga4-realtime"]] as const) {
      const seq = await event(`old-${job}`, provider, capability, ALPHA, at("16:00:05"), "failed", "access");
      await state(seq, at("17:00:05"), "access", null);
      await homeRun(job, at("17:00"), "failed", "1 collection failed.");
      const before = (await lines()).filter((line) => line.startsWith("Job failed")).length;
      await homeRun(job, at("18:00"), "failed", "1 collection failed.");
      expect((await lines()).filter((line) => line.startsWith("Job failed")).length, job).toBe(before + 1);
    }
  });

  it("names every site when one source fails for several together", async () => {
    for (const [asset, id] of [[ALPHA, "a"], [BETA, "b"]] as const) {
      await signal(id, asset, at("18:00"), false);
      await event(`e-${id}`, "google", "ga4-daily", asset, at("18:00"), "failed", "network", ["signal_runs", id]);
    }
    expect(await lines()).toEqual(["Source failed · Alpha and Beta · Analytics daily reports: network error"]);
  });

  it("keeps a job that failed before it read any source, with its site, until that site's job runs again", async () => {
    await siteRun("counters", ALPHA, at("17:00"), "uncertain", "This step failed.");
    await siteRun("counters", BETA, at("18:00"), "succeeded");
    expect(await lines()).toEqual(["Job failed · Alpha · Live traffic and counters failed"]);
    await siteRun("counters", ALPHA, at("18:01"), "succeeded");
    expect(await lines()).toEqual(["Recovered · Alpha · Live traffic and counters failed, then ran again"]);
  });

  it("keeps the job beside a source line when one of its failures has none", async () => {
    await signal("a-1", ALPHA, at("18:00:10"), false);
    await event("e-1", "google", "ga4-daily", ALPHA, at("18:00:10"), "failed", "network", ["signal_runs", "a-1"]);
    await siteRun("counters", ALPHA, at("18:00"), "exhausted", "2 collections failed.");
    await siteRun("counters", BETA, at("18:01"), "exhausted", "1 collection failed.");
    expect((await lines()).sort()).toEqual([
      "Job failed · Alpha and Beta · Live traffic and counters failed 2 times",
      "Source failed · Alpha · Analytics daily reports: network error",
    ]);
  });

  it("keeps a job that was cut off, whatever its sources recorded", async () => {
    await signal("a-1", ALPHA, at("18:00:10"), false);
    await siteRun("counters", ALPHA, at("18:00"), "uncertain", "This step failed.");
    expect(await lines()).toHaveLength(2);
  });

  it("states a source that has failed since before the window by its latest attempt, not by each run", async () => {
    const seq = await event("old", "stripe", "stripe-revenue", ALPHA, "2026-09-20T10:20:00.000Z", "failed", "access");
    await state(seq, at("18:20:05"), "access", null);
    for (const time of ["16:20", "17:20", "18:20"]) await siteRun("stripe", null, at(time), "exhausted");
    expect(await lines()).toEqual(["Source failed · Alpha · Daily Stripe receipts: access denied"]);
  });

  it("does not let a source that recovered during a run account for that run's failure", async () => {
    await event("s-1", "stripe", "stripe-revenue", ALPHA, at("17:20:05"), "failed", "network");
    await event("s-2", "stripe", "stripe-revenue", ALPHA, at("18:20:05"), "recovered");
    await siteRun("stripe", null, at("17:20"), "exhausted");
    await siteRun("stripe", null, at("18:20"), "exhausted");
    expect((await lines()).sort()).toEqual([
      "Job failed · - · Stripe revenue failed",
      "Recovered · Alpha · Daily Stripe receipts: network error, now working",
    ]);
  });

  it("marks a failure recovered when the source works again under a new connection", async () => {
    await event("s-1", "stripe", "stripe-revenue", ALPHA, at("17:20"), "failed", "access");
    const seq = await event("s-2", "stripe", "stripe-revenue", BETA, at("17:21"), "failed", "access", ["live", "s-2"], "other");
    await state(seq, at("17:21"), "access", null);
    const fresh = await pg.call.write(async (tx) => (await tx.query<{ seq: string }>(
      `INSERT INTO noticeos.capability_targets (workspace_id, provider, connection_revision, capability, asset_id, target_id, family)
       VALUES ($1, 'stripe', 'reconnected', 'stripe-revenue', $2, 'target', '') RETURNING target_seq::text AS seq`, [tx.workspaceId, ALPHA]))[0]!.seq);
    await state(fresh, at("18:20"), null, at("18:20"));
    expect((await lines()).sort()).toEqual([
      "Recovered · Alpha · Daily Stripe receipts: access denied, now working",
      "Source failed · Beta · Daily Stripe receipts: access denied",
    ]);
  });

  it("does not take a standalone run a person pressed for one site as every site's recovery", async () => {
    await homeRun("counters", at("16:00"), "failed", "A workflow step failed. Check service logs for details.");
    await homeRun("counters", at("17:00"), "ran", MANUAL_RUN_DETAIL);
    expect(await lines()).toEqual(["Job failed · - · Live traffic and counters failed"]);
    await homeRun("counters", at("18:00"), "ran");
    expect(await lines()).toEqual(["Recovered · - · Live traffic and counters failed, then ran again"]);
  });

  it("names a job only customer servers run", async () => {
    await siteRun("site-counters", BETA, at("18:00"), "exhausted");
    expect(await lines()).toEqual(["Job failed · Beta · Product counters failed"]);
  });
});
