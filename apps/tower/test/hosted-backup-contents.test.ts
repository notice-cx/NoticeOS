// @vitest-environment node
//
// A customer server keeps a backup run's contents in the job journal. The page
// of that run is open to every member of the workspace, a viewer included, and
// none of them can open the server's folders.

import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BACKUP_PARTS, backupEvidenceFromReport } from "../../../packages/contract/src/backup-evidence.mts";
import { captureWorkflowDiagnostic } from "../../../scripts/workflow-diagnostics.mts";
import { captureWorkflowOutput } from "../../../scripts/workflow-output.mts";
import { stepResult } from "../../../scripts/workflow-trace.mts";
import { handleHostedWorkflowRead } from "../worker/hosted-workflow-read";
import { WORKFLOW_DEFINITIONS, installedWorkflows, type WorkflowsPayload } from "../shared/workflows";
import { createTestStore, postgresUnavailable, type TestStore } from "./postgres-store";

const NOW = Date.parse("2026-09-22T19:30:00.000Z");
const STARTED = "2026-09-22T04:00:00.000Z";
const FINISHED = "2026-09-22T04:00:26.000Z";
const LOCAL = "/state/.local/backups/2026-09-22";
const OFFSITE = "/srv/private-sync/backups/2026-09-22";

function report(offsiteLeftovers?: Record<string, unknown>) {
  return {
    startedAt: "2026-09-22T04:00:01.000Z", finishedAt: "2026-09-22T04:00:25.000Z", context: "backup-worker",
    backupSet: { path: LOCAL, complete: true }, locations: { offsite: { path: OFFSITE, context: "host" } },
    stages: Object.fromEntries([...BACKUP_PARTS, "publication", "offsite"].map((id) => [id, { status: "completed", copied: 1, expected: 1 }])),
    ...(offsiteLeftovers ? { offsiteLeftovers } : {}),
  };
}

describe.skipIf(postgresUnavailable() !== null)("a backup run on a customer server", () => {
  let pg: TestStore;
  beforeEach(async () => { pg = await createTestStore(); });
  afterEach(() => pg.close());

  async function run(state: "succeeded" | "exhausted" | "running", step: Record<string, unknown> | null, job = "backup"): Promise<WorkflowsPayload & { text: string }> {
    const steps = step ? { [job]: { attempt: 1, startedAt: STARTED, finishedAt: FINISHED, ...step } } : {};
    await pg.call.write(async (tx) => {
      const lease = randomUUID();
      await tx.execute(
        `INSERT INTO noticeos.hosted_job_occurrences (workspace_id, lane, occurrence, service_id, definition_hash, input_hash, state, attempt,
           lease_id, lease_expires_at, steps)
         VALUES ($1, $2, $3, $4::uuid, $5, $5, $6, 1, $4::uuid, $7::timestamptz, $8::jsonb)`,
        [tx.workspaceId, job, STARTED, lease, "0".repeat(64), state, "2100-01-01T00:00:00.000Z", JSON.stringify(steps)]);
      await tx.execute(
        `INSERT INTO noticeos.hosted_job_attempts (workspace_id, lane, occurrence, attempt, lease_id, state, started_at, finished_at)
         VALUES ($1, $2, $3, 1, $4::uuid, $5, $6::timestamptz, $7::timestamptz)`,
        [tx.workspaceId, job, STARTED, lease, state, STARTED, state === "running" ? null : FINISHED]);
    });
    const id = encodeURIComponent(`${job}@${STARTED}/1`);
    const response = await handleHostedWorkflowRead(new Request(`https://fixture.example.com/api/workflows?run=${id}`), pg.call, NOW, undefined, await pg.call.workspaceId());
    const text = await response!.text();
    return { ...JSON.parse(text) as WorkflowsPayload, text };
  }
  const stored = (offsiteLeftovers?: Record<string, unknown>) =>
    captureWorkflowOutput({ ok: true, backup: backupEvidenceFromReport(report(offsiteLeftovers)) });

  it("gives the page what the run saved and the number of folders no cleanup removes", async () => {
    const leftovers = { folders: 2, unreadable: 0, oldest: "2026-08-03" };
    const { backup, selectedRun } = await run("succeeded", { state: "succeeded", output: stored({ ...leftovers, names: ["private-name"] }) });
    expect(backup?.runId).toBe(selectedRun?.id);
    expect(backup?.evidence).toMatchObject({ complete: true, offsiteLeftovers: leftovers,
      local: { status: "completed", path: null }, offsite: { status: "completed", path: null } });
    expect(backup?.evidence.parts.map((part) => [part.id, part.status, part.copied])).toEqual(BACKUP_PARTS.map((id) => [id, "completed", 1]));
    expect(backup?.pathsHidden).toBe(true);
    expect(selectedRun?.steps?.map((step) => step.id)).toEqual([WORKFLOW_DEFINITIONS.find((job) => job.id === "backup")!.stages[0]!.id]);
  });

  it("hides earlier runs from a replacement customer in the list and by id", async () => {
    const { selectedRun } = await run("succeeded", { state: "succeeded", output: stored() });
    const id = selectedRun!.id;
    for (const query of ["", `?run=${encodeURIComponent(id)}`]) {
      const response = await handleHostedWorkflowRead(new Request("https://fixture.example.com/api/workflows" + query), pg.call, NOW);
      const view = await response!.json() as WorkflowsPayload;
      expect(view.workflows.some(item => item.id === "backup")).toBe(false);
      expect(view.selectedRun).toBeFalsy();
      expect(view.backup).toBeUndefined();
      expect(JSON.stringify(view)).not.toContain(id);
    }
  });

  it("keeps the schedule of a server without a backup worker in the list, so that the owner can pause the backup", async () => {
    const own = await pg.call.workspaceId();
    let error: string | null = null;
    // Such a server plans its other jobs and names no backup.
    const clock = { fetch: async () => Response.json({ onlyListedJobs: true, hostLanes: false, registeredJobs: ["freshness"], manualJobs: ["freshness"], overrides: null,
      updatedAt: new Date(NOW).toISOString(), error, jobs: [{ id: "freshness", enabled: true, cron: "0 * * * *", nextRun: null }] }) };
    const listed = async (owner = own) => {
      const read = async (path: string) => await (await handleHostedWorkflowRead(new Request(`https://fixture.example.com/api/${path}`), pg.call, NOW, clock, owner))!.json() as WorkflowsPayload;
      const view = await read("workflows"), jobs = (await read("scheduled-jobs")).runtime?.jobs;
      expect(jobs).toEqual(view.runtime?.jobs);
      expect(view.runtime?.manualJobs).toEqual(["freshness"]);
      expect(view.listedOnly).toEqual(jobs!.some(({ id }) => id === "backup") ? ["backup"] : undefined);
      expect(installedWorkflows(view, true).some(({ id }) => id === "backup")).toBe(jobs!.some(({ id }) => id === "backup"));
      return [jobs!.find(({ id }) => id === "backup"), view.workflows.some(({ id }) => id === "backup")];
    };
    expect(await listed()).toEqual([undefined, false]);

    // Older than the history the page shows. The alert about a missed backup still counts it.
    await pg.call.write((tx) => tx.execute(
      `INSERT INTO noticeos.job_runs (workspace_id, job, started_at, finished_at, outcome, recorded_at)
       VALUES ($1, 'backup', '2026-08-01T04:00:00Z', '2026-08-01T04:00:26Z', 'ran', '2026-08-01T04:00:26Z')`, [tx.workspaceId]));
    const nightly = { id: "backup", cron: "0 4 * * *", nextRun: null };
    expect(await listed()).toEqual([{ ...nightly, enabled: true }, true]);
    expect(await listed(randomUUID())).toEqual([undefined, false]);
    error = "waiting";
    expect(await listed()).toEqual([undefined, false]);
    error = null;

    await pg.call.write((tx) => tx.execute(
      `INSERT INTO noticeos.config_documents (workspace_id, document_key, body, version, updated_at, updated_by)
       VALUES ($1, 'constants', '{"schedules":{"backup":{"enabled":false,"cron":"0 4 * * *"}}}', 1, '2026-09-22T19:00:00Z', 'fixture')`, [tx.workspaceId]));
    expect(await listed()).toEqual([{ ...nightly, enabled: false }, true]);
  });

  it("sends no folder name and no path, in the contents, the captured output or a diagnostic", async () => {
    const { text, selectedRun } = await run("exhausted", { state: "failed", summary: `Could not write private-name to ${OFFSITE}.`,
      output: stored({ folders: 2, unreadable: 1, oldest: null, names: ["private-name"] }),
      diagnostics: { output: captureWorkflowDiagnostic({ folder: OFFSITE, leftovers: ["private-name"] }) } });
    expect(selectedRun?.steps?.[0]?.output?.backup?.offsiteLeftovers?.folders).toBe(2);
    for (const secret of [LOCAL, OFFSITE, "/state", "/srv", "private-sync", "private-name"]) expect(text).not.toContain(secret);
  });

  it.each([{ ok: true }, { ok: false }, { outcome: "skipped" }])("keeps the fixed sentence of a backup that answered %j", async (answer) => {
    const { state, summary } = stepResult(answer);
    const { selectedRun } = await run(state === "failed" ? "exhausted" : "succeeded", { state, summary });
    expect(summary).toBeTruthy();
    expect(selectedRun?.steps?.[0]?.summary).toBe(summary);
  });

  it.each([["running", null], ["exhausted", { state: "failed" }]] as const)("claims no contents for a run that is %s without a record", async (state, step) => {
    const { backup, selectedRun } = await run(state, step);
    expect(selectedRun?.workflowId).toBe("backup");
    expect(backup).toBeUndefined();
  });

  it("keeps another job's diagnostics", async () => {
    const diagnostics = { output: captureWorkflowDiagnostic({ checked: 3 }) };
    const { selectedRun, backup } = await run("succeeded", { state: "succeeded", diagnostics }, "counters");
    expect(selectedRun?.steps?.[0]?.diagnostics).toEqual(diagnostics);
    expect(backup).toBeUndefined();
  });
});
