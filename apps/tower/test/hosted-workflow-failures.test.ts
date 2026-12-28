// @vitest-environment node
//
// A customer server runs a job once per site. The job's state on Workflows is
// failed while any site it covers failed last, naming that site.

import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { customerJobSubject, type CustomerArchive } from "../../../scripts/customer-collection.mjs";
import { handleHostedWorkflowRead } from "../worker/hosted-workflow-read";
import type { WorkflowsPayload } from "../shared/workflows";
import { createTestStore, postgresUnavailable, type TestStore } from "./postgres-store";
import { addSites } from "./sites";

const NOW = Date.parse("2026-09-22T19:30:00.000Z");
const ALPHA = "alpha.example.com";
const BETA = "beta.example.com";

describe.skipIf(postgresUnavailable() !== null)("a job that runs once per site", () => {
  let pg: TestStore;
  beforeEach(async () => {
    pg = await createTestStore();
    await addSites(pg, [[ALPHA, "Alpha"], [BETA, "Beta"]].map(([id, displayName]) =>
      ({ id: id!, displayName: displayName!, status: "live", senseOnly: 0, isOs: 0, createdAt: "2026-01-01T00:00:00.000Z" })));
  });
  afterEach(() => pg.close());

  type Result = "succeeded" | "exhausted" | "uncertain" | "skipped";
  /** One site's run of a round, `seconds` after the round began. */
  async function run(asset: string, round: string, seconds: number, result: Result, options: { job?: string; archive?: CustomerArchive; manual?: true } = {}): Promise<void> {
    const { job = "counters", archive, manual } = options;
    const scheduled = `2026-09-22T${round}:00.000Z`;
    const started = new Date(Date.parse(scheduled) + seconds * 1000).toISOString();
    const occurrence = `${manual ? "manual/" : ""}${scheduled}/${createHash("sha256").update(customerJobSubject(asset, archive)).digest("hex")}`;
    const step = result === "succeeded" ? "succeeded" : result === "skipped" ? "skipped" : "failed";
    const stored = result === "skipped" ? "succeeded" : result;
    await pg.call.write(async (tx) => {
      await tx.execute(
        `INSERT INTO noticeos.hosted_job_occurrences (workspace_id, lane, occurrence, service_id, definition_hash, input_hash, state, attempt,
           lease_id, lease_expires_at, steps)
         VALUES ($1, $2, $3, $4::uuid, $5, $5, $6, 1, $4::uuid, $7::timestamptz, $8::jsonb)`,
        [tx.workspaceId, job, occurrence, randomUUID(), "0".repeat(64), stored, started, JSON.stringify({ collect: { state: step, attempt: 1 } })]);
      await tx.execute(
        `INSERT INTO noticeos.hosted_job_attempts (workspace_id, lane, occurrence, attempt, lease_id, state, started_at, finished_at)
         VALUES ($1, $2, $3, 1, $4::uuid, $5, $6::timestamptz, $6::timestamptz)`,
        [tx.workspaceId, job, occurrence, randomUUID(), stored, started]);
    });
  }
  async function shown(job = "counters") {
    const response = await handleHostedWorkflowRead(new Request("https://fixture.example.com/api/workflows"), pg.call, NOW);
    const { latest, unresolved, failingSites } = (await response!.json() as WorkflowsPayload).workflows.find((workflow) => workflow.id === job)!;
    const decides = unresolved ?? latest;
    return [decides?.state, decides?.site, failingSites];
  }

  it("is failed while its first site is, though the second then succeeded, until that site's own next success", async () => {
    await run(ALPHA, "18:00", 0, "exhausted");
    await run(BETA, "18:00", 5, "succeeded");
    expect(await shown()).toEqual(["failed", "Alpha", ["Alpha"]]);

    await run(BETA, "19:00", 0, "succeeded");
    expect(await shown()).toEqual(["failed", "Alpha", ["Alpha"]]);

    await run(ALPHA, "19:00", 5, "succeeded");
    expect(await shown()).toEqual(["succeeded", "Alpha", undefined]);
  });

  it("still says which run is the newest while an older failure decides the state", async () => {
    await run(ALPHA, "18:00", 0, "exhausted");
    await run(BETA, "18:00", 5, "succeeded");
    const response = await handleHostedWorkflowRead(new Request("https://fixture.example.com/api/workflows"), pg.call, NOW);
    const summary = (await response!.json() as WorkflowsPayload).workflows.find((workflow) => workflow.id === "counters")!;
    expect([summary.latest?.site, summary.latest?.state]).toEqual(["Beta", "succeeded"]);
    expect([summary.unresolved?.site, summary.unresolved?.state]).toEqual(["Alpha", "failed"]);
  });

  it("counts a site that was only run by hand, before the first scheduled round and after one", async () => {
    await run(ALPHA, "15:00", 0, "exhausted", { manual: true });
    await run(BETA, "15:00", 5, "succeeded", { manual: true });
    expect(await shown()).toEqual(["failed", "Alpha", ["Alpha"]]);

    // Two rounds without it: the job no longer covers that site.
    await run(BETA, "16:00", 0, "succeeded");
    await run(BETA, "17:00", 0, "succeeded");
    expect((await shown())[0]).toBe("succeeded");

    await run(ALPHA, "17:30", 0, "exhausted", { manual: true });
    await run(BETA, "17:30", 5, "succeeded", { manual: true });
    expect(await shown()).toEqual(["failed", "Alpha", ["Alpha"]]);
  });

  it("names every site that is failing, and is not cleared by a run that did nothing", async () => {
    await run(ALPHA, "18:00", 0, "exhausted");
    await run(BETA, "18:00", 5, "exhausted");
    await run(ALPHA, "19:00", 0, "skipped");
    await run(BETA, "19:00", 5, "skipped");
    expect(await shown()).toEqual(["failed", "Beta", ["Alpha", "Beta"]]);
  });

  it("keeps one archive report's failure apart from the same site's other reports", async () => {
    const report = (name: string) => ({ job: "signal-dumps", archive: { provider: "ga4", report: name } as CustomerArchive });
    await run(ALPHA, "12:15", 0, "exhausted", report("events"));
    await run(ALPHA, "12:15", 5, "succeeded", report("landing-pages"));
    expect(await shown("signal-dumps")).toEqual(["failed", "Alpha", ["Alpha"]]);
    await run(ALPHA, "14:00", 0, "succeeded", { ...report("events"), manual: true });
    expect((await shown("signal-dumps"))[0]).toBe("succeeded");
  });

  it("does not call an unfinished site's run a success", async () => {
    await run(ALPHA, "18:00", 0, "uncertain");
    await run(BETA, "18:00", 5, "succeeded");
    expect(await shown()).toEqual(["unknown", "Alpha", undefined]);
  });

  it("keeps a confirmed failure through a run that was cut off", async () => {
    await run(ALPHA, "17:00", 0, "exhausted");
    await run(BETA, "17:00", 5, "succeeded");
    await run(ALPHA, "18:00", 0, "uncertain");
    expect(await shown()).toEqual(["failed", "Alpha", ["Alpha"]]);
    await run(BETA, "18:00", 5, "succeeded");
    expect(await shown()).toEqual(["failed", "Alpha", ["Alpha"]]);
    await run(ALPHA, "19:00", 0, "succeeded");
    expect((await shown())[0]).toBe("succeeded");
  });

  it("keeps an only site's failure through a run that did nothing", async () => {
    await run(ALPHA, "17:00", 0, "exhausted");
    await run(ALPHA, "18:00", 0, "skipped");
    expect(await shown()).toEqual(["failed", "Alpha", ["Alpha"]]);
  });

  it("counts a run by hand after a round was due, though that round started late", async () => {
    await run(ALPHA, "16:10", 0, "exhausted", { manual: true });
    await run(BETA, "16:00", 1800, "succeeded");
    await run(BETA, "17:00", 0, "succeeded");
    expect(await shown()).toEqual(["failed", "Alpha", ["Alpha"]]);
  });

  it("forgets a site the job no longer covers, and one that is archived", async () => {
    await run(ALPHA, "16:00", 0, "exhausted");
    await run(BETA, "16:00", 5, "succeeded");
    await pg.call.write((tx) => tx.execute("UPDATE noticeos.assets SET status = 'retired' WHERE asset_id = $1", [ALPHA]));
    expect((await shown())[0]).toBe("succeeded");
    await pg.call.write((tx) => tx.execute("UPDATE noticeos.assets SET status = 'live' WHERE asset_id = $1", [ALPHA]));
    expect((await shown())[0]).toBe("failed");
    await run(BETA, "17:00", 0, "succeeded");
    await run(BETA, "18:00", 0, "succeeded");
    expect((await shown())[0]).toBe("succeeded");
  });
});
