// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { openWorkspaceStore, type Transaction, type WorkspaceStore } from "@noticeos/postgres";
import type { WorkspaceContext } from "../../../scripts/workspace-admission.mjs";
import { runState } from "../shared/agent-runs";
import { controlAgentRun, readAgentWork, setAgentWorkPause } from "../worker/agent-run-control";
import { completeAnalysisWorkflowRun, createAnalysisWorkflow, startAnalysisWorkflowRun } from "../worker/analysis-workflow-store";
import { handleMcpRequest, type McpDeps } from "../worker/mcp-route";
import { seedAssets } from "./invented-sites";
import { createTestStore, type TestStore } from "./postgres-store";

const PERSON = "00000000-0000-4000-8000-000000000003", COLLEAGUE = "00000000-0000-4000-8000-000000000004";
const nothing = { outcome: "no-action", summary: "Nothing needs a change.", findings: [] };
const stopped = { outcome: "failed", summary: "Stopped when asked.", findings: [] };
const agent = (clientId: string, principalId = PERSON, allowedActions = ["analysis.read", "analysis.complete"]) =>
  ({ principalKind: "agent", principalId, agentClientId: clientId, entryProfile: "hosted", allowedActions }) as unknown as WorkspaceContext;
const [one, two] = [agent("client-1"), agent("client-2")];

let ctx: TestStore;
let workflowId: string, runId: string;

interface Answer { isError?: boolean; content: { text: string }[]; structuredContent?: { run: { control: { state: string; assignment: number | null; direction: string | null; instruction: string }; result: unknown } } }
async function tool(caller: WorkspaceContext, name: string, args: Record<string, unknown>, store: WorkspaceStore = ctx.call): Promise<Answer> {
  const request = new Request("https://tower.local/api/mcp", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
  const deps = { now: new Date(), ingest: { researchLookup: vi.fn() } } as unknown as McpDeps;
  return ((await (await handleMcpRequest(request, store, deps, null, caller)).json()) as { result: Answer }).result;
}
const open = async (caller: WorkspaceContext, run = runId) => (await tool(caller, "read_analysis_run", { workflowId, runId: run })).structuredContent!.run.control;
const submit = (caller: WorkspaceContext, assignment: number | undefined, result: unknown = nothing, store?: WorkspaceStore, run = runId) =>
  tool(caller, "complete_analysis_run", { workflowId, runId: run, ...(assignment === undefined ? {} : { assignment }), result }, store);
const refusal = async (answer: Promise<Answer>) => { const { isError, content } = await answer; return isError ? content[0]!.text.split(":")[0] : null; };
const control = (body: Record<string, unknown>, store: WorkspaceStore = ctx.call, run = runId) => controlAgentRun(store, workflowId, run, body, PERSON);
const work = (viewer = PERSON) => readAgentWork(ctx.call, viewer);
const seen = async (run = runId) => { const { runs, pause } = await work(); const found = runs.find(({ id }) => id === run)!; return { ...found, state: runState(found, pause, Date.now()) }; };
const results = async () => (await ctx.call.read(tx => tx.query<{ n: number }>("SELECT count(result)::int AS n FROM noticeos.analysis_workflow_runs WHERE workspace_id=$1::uuid", [tx.workspaceId])))[0]!.n;

/** This session's writes, held open after their last statement until `before` is done. */
const holding = (store: WorkspaceStore, before: () => Promise<unknown>): WorkspaceStore =>
  ({ ...store, read: work => store.read(work), write: work => store.write(async (tx: Transaction) => { const done = await work(tx); await before(); return done; }) });
async function session<T>(use: (store: WorkspaceStore) => Promise<T>): Promise<T> {
  const store = openWorkspaceStore(ctx.url);
  try { return await use(store); } finally { await store.close(); }
}
/** Another session of this copy is waiting for a lock. */
const blocked = () => vi.waitFor(async () => expect((await ctx.call.read(tx => tx.query<{ n: number }>(
  "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")))[0]!.n).toBeGreaterThan(0), { timeout: 5_000, interval: 10 });

beforeEach(async () => {
  ctx = await createTestStore();
  await seedAssets(ctx);
  ({ id: workflowId } = await createAnalysisWorkflow(ctx.call, { name: "Weekly review", template: "weekly-search-review", assetIds: ["meadow.example"], trigger: { kind: "manual" } }, "synthetic-review", { principalId: PERSON }));
  ({ id: runId } = await startAnalysisWorkflowRun(ctx.call, workflowId, { source: "manual", key: "synthetic-run" }, { principalId: PERSON }));
});

describe("reassigned work", () => {
  it("shows an opened run as reported, and lets the agent that holds it finish", async () => {
    expect((await seen()).state).toBe("waiting");
    expect(await open(one)).toMatchObject({ state: "open", assignment: 1 });
    expect(await seen()).toMatchObject({ state: "working", mayPublish: false, control: { seen: { clientId: "client-1", own: true } } });
    expect((await work(COLLEAGUE)).runs[0]!.control.seen).toMatchObject({ clientId: null, own: false });
    expect(await refusal(submit(one, 1))).toBeNull();
    expect(await seen()).toMatchObject({ state: "reported", finishedBy: { kind: "agent", clientId: "client-1" } });
    expect(await refusal(submit(one, 1))).toBeNull();
    await expect(control({ action: "take-over", assignment: 1 })).rejects.toMatchObject({ code: "analysis_run_finished" });
  });

  it("notes no call from an agent that may only read", async () => {
    await open(agent("client-9", PERSON, ["analysis.read"]));
    expect((await seen()).state).toBe("waiting");
  });

  it("refuses the older session once a replacement agent holds the work", async () => {
    await open(one);
    await control({ action: "hand-over", assignment: 1, direction: "Look at phones first.", clientId: "client-2" });
    for (const assignment of [undefined, 1, 2]) expect(await refusal(submit(one, assignment))).toBe("analysis_run_reassigned");
    expect(await open(one)).toMatchObject({ state: "not-yours", assignment: null, direction: null });
    expect(await open(two)).toMatchObject({ state: "open", assignment: 2, direction: "Look at phones first." });
    expect(await refusal(submit(agent("client-2", COLLEAGUE), 2))).toBe("analysis_run_reassigned");
    expect(await results()).toBe(0);
    expect(await refusal(submit(two, 2))).toBeNull();
    expect((await seen()).finishedBy).toMatchObject({ clientId: "client-2" });
  });

  it("refuses every agent, and a page from before, once a person takes over", async () => {
    await open(one);
    await control({ action: "take-over", assignment: 1 });
    for (const assignment of [1, 2]) expect(await refusal(submit(one, assignment))).toBe("analysis_run_reassigned");
    const finish = (assignment: number) => completeAnalysisWorkflowRun(ctx.call, workflowId, runId, nothing, { principalId: PERSON }, assignment);
    await expect(finish(1)).rejects.toMatchObject({ status: 409, code: "analysis_run_reassigned" });
    await expect(control({ action: "hand-over", assignment: 1 })).rejects.toMatchObject({ code: "analysis_run_reassigned" });
    expect((await seen()).state).toBe("yours");
    await finish(2);
    expect((await seen()).finishedBy).toMatchObject({ kind: "person" });
  });

  it.each(["take-over", "hand-over"])("refuses a result that raced a %s, decided in the same transaction", async action => {
    await open(one);
    await session(async person => {
      let late!: Promise<string | null | undefined>;
      await control({ action, assignment: 1 }, holding(person, async () => { late = refusal(submit(one, 1)); await blocked(); }));
      expect(await late).toBe("analysis_run_reassigned");
    });
    expect(await results()).toBe(0);
  });

  it("refuses a take-over that raced a result, and keeps the result", async () => {
    await open(one);
    await session(async person => {
      let late!: Promise<unknown>;
      expect(await refusal(submit(one, 1, nothing, holding(person, async () => { late = control({ action: "take-over", assignment: 1 }).catch(error => error.code); await blocked(); })))).toBeNull();
      expect(await late).toBe("analysis_run_finished");
    });
    expect((await seen()).state).toBe("reported");
  });

  it("lets one of two people decide from the same page", async () => {
    const answers = await session(other => Promise.allSettled([control({ action: "take-over", assignment: 1 }), control({ action: "hand-over", assignment: 1 }, other)]));
    expect(answers.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((await seen()).control.assignment).toBe(2);
  });

  it("refuses fields that would claim more authority", async () => {
    for (const body of [{ action: "stop", assignment: 1, mayPublish: true }, { action: "take-over", assignment: 1, principalId: COLLEAGUE }, { action: "release", assignment: 1 },
      { action: "stop" }, { action: "stop", assignment: "1" }, { action: "stop", assignment: 1, direction: "x" }, { action: "hand-over", assignment: 1, direction: " " },
      { action: "hand-over", assignment: 1, direction: "x".repeat(1_001) }, { action: "hand-over", assignment: 1, clientId: "" }])
      await expect(control(body), JSON.stringify(body)).rejects.toMatchObject({ status: 400, code: "invalid_run_control" });
  });
});

describe("stopping and pausing", () => {
  it("shows a stop as requested until the working agent confirms it", async () => {
    await open(one);
    await control({ action: "stop", assignment: 1 });
    expect((await seen()).state).toBe("stop-requested");
    expect(await open(one)).toMatchObject({ state: "stop-requested", instruction: expect.stringContaining("Stop now") });
    expect(await refusal(submit(one, 1))).toBe("analysis_run_stop_requested");
    expect(await refusal(submit(two, 1, stopped))).toBe("analysis_run_reassigned");
    expect((await seen()).state).toBe("stop-requested");
    expect(await refusal(submit(one, 1, stopped))).toBeNull();
    expect((await seen()).state).toBe("stopped");
  });

  it("pauses one product or all work, for agents and not for people", async () => {
    await open(one);
    const pause = (body: Record<string, unknown>) => setAgentWorkPause(ctx.call, body, PERSON);
    expect(await pause({ expect: 0, paused: true, product: "meadow.example" })).toEqual({ version: 1, all: false, products: ["meadow.example"] });
    expect((await seen()).state).toBe("paused");
    expect(await refusal(submit(one, 1))).toBe("agent_work_paused");

    await expect(pause({ expect: 0, paused: false, product: "meadow.example" })).rejects.toMatchObject({ status: 409, code: "agent_pause_changed" });
    await expect(pause({ expect: 1, paused: true, product: "unknown.example" })).rejects.toMatchObject({ status: 404 });
    await expect(pause({ expect: 1, paused: false, mayPublish: true })).rejects.toMatchObject({ status: 400 });
    await pause({ expect: 1, paused: true });
    // Resuming everything leaves a product's own pause in place.
    expect(await pause({ expect: 2, paused: false })).toEqual({ version: 3, all: false, products: ["meadow.example"] });
    expect(await refusal(submit(one, 1))).toBe("agent_work_paused");
    await pause({ expect: 3, paused: false, product: "meadow.example" });
    expect(await refusal(submit(one, 1))).toBeNull();
  });

  it("lets no result commit once a pause is answered", async () => {
    await open(one);
    await session(async person => {
      let late!: Promise<string | null | undefined>;
      await setAgentWorkPause(holding(person, async () => { late = refusal(submit(one, 1)); await blocked(); }), { expect: 0, paused: true }, PERSON);
      expect(await late).toBe("agent_work_paused");
    });
    expect(await results()).toBe(0);
  });

  it("answers a pause only after a result already being written", async () => {
    await open(one);
    await session(async writer => {
      let paused = false, late!: Promise<unknown>;
      expect(await refusal(submit(one, 1, nothing, holding(writer, async () => {
        late = setAgentWorkPause(ctx.call, { expect: 0, paused: true }, PERSON).then(() => { paused = true; });
        await blocked();
        expect(paused).toBe(false);
      })))).toBeNull();
      await late;
    });
    expect(await results()).toBe(1);
  });
});

describe("retrying", () => {
  const retry = (key: string, assignment?: number, store: WorkspaceStore = ctx.call) =>
    startAnalysisWorkflowRun(store, workflowId, { source: "manual", key, retryOf: runId, assignment }, { principalId: PERSON });

  it("starts one run for a retry that was interrupted and sent again, and ends the first", async () => {
    await open(one);
    await expect(session(store => retry("synthetic-retry", 1, holding(store, async () => { throw new Error("connection lost"); })))).rejects.toThrow("connection lost");
    expect((await seen()).state).toBe("working");
    const [again, twice] = await session(other => Promise.all([retry("synthetic-retry", 1), retry("synthetic-retry", 1, other)]));
    expect(twice.id).toBe(again.id);
    expect((await retry("synthetic-retry", 1)).id).toBe(again.id);
    expect((await work()).runs).toHaveLength(2);
    expect(await seen()).toMatchObject({ state: "replaced", control: { replacedBy: again.id } });
    expect(await refusal(submit(one, 1))).toBe("analysis_run_reassigned");
    expect(await refusal(submit(one, 2))).toBe("analysis_run_reassigned");
    await expect(control({ action: "hand-over", assignment: 2 })).rejects.toMatchObject({ code: "analysis_run_reassigned" });
    await expect(retry("synthetic-second-retry", 2)).rejects.toMatchObject({ code: "analysis_run_replaced" });
    expect(await refusal(submit(two, 1, nothing, undefined, again.id))).toBeNull();
  });

  it("keeps the saved evidence and the direction, and replaces nothing unseen", async () => {
    await control({ action: "hand-over", assignment: 1, direction: "Look at phones first." });
    await expect(retry("synthetic-retry")).rejects.toMatchObject({ code: "analysis_run_reassigned" });
    await expect(retry("synthetic-retry", 1)).rejects.toMatchObject({ code: "analysis_run_reassigned" });
    const next = await retry("synthetic-retry", 2);
    const evidence = await ctx.call.read(tx => tx.query<{ n: number }>("SELECT count(DISTINCT input->'evidence')::int AS n FROM noticeos.analysis_workflow_runs WHERE workspace_id=$1::uuid", [tx.workspaceId]));
    expect(evidence[0]!.n).toBe(1);
    expect(await open(two, next.id)).toMatchObject({ state: "open", assignment: 1, direction: "Look at phones first." });
  });

  it("refuses to replace a run that finished since the page was read", async () => {
    await submit(one, 1);
    await expect(retry("synthetic-retry", 1)).rejects.toMatchObject({ code: "analysis_run_reassigned" });
    expect((await retry("synthetic-later-retry")).retryOf).toBe(runId);
  });
});

it("says when unfinished runs were left out of the list", async () => {
  expect((await work()).more).toEqual({ open: false, finished: false, unread: false });
  for (let n = 0; n < 40; n += 1) await startAnalysisWorkflowRun(ctx.call, workflowId, { source: "manual", key: `synthetic-more-${n}` }, { principalId: PERSON });
  const { runs, more } = await work();
  expect(more).toEqual({ open: true, finished: false, unread: false });
  expect(runs).toHaveLength(40);
});

it("lists the other runs, and still pauses, when one run's decisions cannot be read", async () => {
  const { id } = await startAnalysisWorkflowRun(ctx.call, workflowId, { source: "manual", key: "synthetic-other" }, { principalId: PERSON });
  await control({ action: "stop", assignment: 1 });
  // A later release may have saved a decision that this one does not know.
  await ctx.call.write(tx => tx.execute(`UPDATE noticeos.config_documents SET body=jsonb_set(body::jsonb,'{holder}','"committee"')::json
    WHERE workspace_id=$1::uuid AND document_key='agent-run-' || $2::text`, [tx.workspaceId, runId]));
  const { runs, more, pause } = await work();
  expect(runs.map(run => run.id)).toEqual([id]);
  expect(more.unread).toBe(true);
  expect(await setAgentWorkPause(ctx.call, { expect: pause.version, paused: true }, PERSON)).toMatchObject({ all: true });
  // It is never read as an open run.
  await submit(one, 1);
  expect(await results()).toBe(0);
});

it("reads one check for each task, and a missed target outweighs a met one", async () => {
  await ctx.call.write(async tx => {
    for (const [n, task, outcome] of [[1, "example-1", "ship_confirmed"], [2, "example-1", "kill_confirmed"], [3, "example-2", "ship_confirmed"], [4, "example-3", "inconclusive"], [5, "example-2", "inconclusive"]] as const)
      await tx.execute(`INSERT INTO noticeos.watch_windows(workspace_id,window_id,asset_id,ref_kind,ref,metric_integration,metric,registered_at,baseline_start,baseline_end,check_offsets,status,outcome,readback_bead,closed_at)
        VALUES($1::uuid,$2,'meadow.example','manual',$2,'gsc','clicks',$3::timestamptz,'2026-01-01','2026-01-02','{7}','closed',$4,$5,now())`,
      [tx.workspaceId, `window-${n}`, `2026-01-0${n + 2}T00:00:00Z`, outcome, task]);
  });
  expect(Object.fromEntries((await work()).checks.map(({ taskId, outcome }) => [taskId, outcome]))).toEqual({ "example-1": "kill_confirmed", "example-2": "ship_confirmed", "example-3": "inconclusive" });
});
