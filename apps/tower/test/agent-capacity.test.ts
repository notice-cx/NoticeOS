// @vitest-environment node
import type { WorkspaceStore } from "@noticeos/postgres";
import { describe, expect, it } from "vitest";
import type { AnalysisResult, AnalysisStart, AnalysisTemplateId, AnalysisTrigger } from "../shared/analysis-workflows";
import { AGENT_CAPACITY_KEY, lockAgentCapacity, readAgentLedger } from "../worker/agent-capacity";
import { answerExtraAgentWork, completeAnalysisWorkflowRun, createAnalysisWorkflow, listWaitingAnalyses, readAnalysisWorkflow,
  setAnalysisWorkflowEnabled, startAnalysisWorkflowRun, startWaitingAnalyses, waitingAnalysesThatFit } from "../worker/analysis-workflow-store";
import { readWorkspaceDocument } from "../worker/workspace-document";
import { createTestStore, createTwoWorkspaceStores } from "./postgres-store";

const PERSON = { principalId: "00000000-0000-4000-8000-000000000011" };
const OWNER = { principalId: "00000000-0000-4000-8000-000000000012" };
const SERVICE = { principalId: "00000000-0000-4000-8000-000000000013" };
const ASSET = "meadow.example";
const MONDAY: AnalysisTrigger = { kind: "weekly", weekday: 1, hour: 9, minute: 0, timeZone: "UTC" };
/** A new improvement holds 525 cents and one product's month includes 1,413, so two fit. */
const IMPROVEMENT = 525;

/** One workspace with one product and a clock the test sets. */
async function workspace(store?: WorkspaceStore) {
  const call = store ?? (await createTestStore()).call;
  await call.write(tx => tx.execute(`INSERT INTO noticeos.assets (workspace_id, asset_id, domain, display_name, status, sense_only, is_os, created_at, updated_at)
    VALUES ($1::uuid, $2, $2, 'Meadow', 'live', false, false, '2026-01-01', '2026-01-01')`, [tx.workspaceId, ASSET]));
  let at = "2026-11-30T10:00:00.000Z", keys = 0;
  const now = () => at;
  return {
    call, now, clock: (value: string) => { at = value; },
    async saved(template: AnalysisTemplateId, trigger: AnalysisTrigger = { kind: "manual" }) {
      const { id } = await createAnalysisWorkflow(call, { name: `Review ${++keys}`, template, assetIds: [ASSET], trigger }, `create-${keys}`, PERSON);
      await call.write(tx => tx.execute("UPDATE noticeos.analysis_workflows SET updated_at='2026-01-02' WHERE workspace_id=$1::uuid AND workflow_id=$2::uuid", [tx.workspaceId, id]));
      return id;
    },
    start: (id: string, retryOf?: string) => startAnalysisWorkflowRun(call, id, { source: "manual", key: `run-${++keys}`, retryOf }, PERSON, now),
    weekly: (id: string, scheduledAt: string) => startAnalysisWorkflowRun(call, id, { source: "weekly", scheduledAt }, SERVICE, now),
    finish: (id: string, runId: string, outcome: AnalysisResult["outcome"] = "no-action") =>
      completeAnalysisWorkflowRun(call, id, runId, { outcome, summary: "Synthetic result.", findings: [] }, PERSON),
    look: async () => { for (const id of await waitingAnalysesThatFit(call, now)) await startWaitingAnalyses(call, id, now); },
    waiting: () => listWaitingAnalyses(call, now),
    runs: async (id: string) => (await readAnalysisWorkflow(call, id, now)).runs,
    capacity: async () => (await call.read(tx => readAgentLedger(tx, at))).capacity,
    document: () => call.read(async tx => (await readWorkspaceDocument(tx, AGENT_CAPACITY_KEY))?.body as { waiting: unknown[]; allowed: unknown[] } | undefined),
  };
}
const started = ({ run }: AnalysisStart) => { if (!run) throw new Error("The run did not start."); return run; };

describe("two starts at once", () => {
  it("cannot both take the last included capacity", async () => {
    const w = await workspace();
    const [first, second, third] = [await w.saved("seo-ai-visibility"), await w.saved("seo-ai-visibility"), await w.saved("seo-ai-visibility")];
    started(await w.start(first));
    // Holds the balance until both transactions have asked for it, so neither has read it before the other.
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let locked!: () => void;
    const ready = new Promise<void>(resolve => { locked = resolve; });
    const holder = w.call.write(async tx => { await lockAgentCapacity(tx); locked(); await held; });
    await ready;
    const competing = Promise.all([w.start(second), w.start(third)]);
    await expect.poll(() => w.call.read(async tx => (await tx.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM pg_locks WHERE locktype='advisory' AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())"))[0]!.count),
    { timeout: 10_000 }).toBe(2);
    release();
    await holder;
    const results = await competing;
    expect(results.filter(result => result.run)).toHaveLength(1);
    expect(results.filter(result => result.waiting)).toHaveLength(1);
    const { included, used } = await w.capacity();
    expect(used).toBe(2 * IMPROVEMENT);
    expect(used).toBeLessThanOrEqual(included);
    expect((await w.runs(second)).length + (await w.runs(third)).length).toBe(1);
  });

  it("counts each workspace's work apart", async () => {
    const stores = await createTwoWorkspaceStores();
    const [w, other] = [await workspace(stores.first), await workspace(stores.second)];
    const id = await w.saved("seo-ai-visibility");
    for (const _ of [1, 2]) started(await w.start(id));
    expect((await w.start(id)).waiting).toBeDefined();
    expect(await other.waiting()).toEqual([]);
    expect((await other.capacity()).used).toBe(0);
    started(await other.start(await other.saved("seo-ai-visibility")));
  });
});

describe("a run that waits", () => {
  it("starts once a result settles earlier work, and only once", async () => {
    const w = await workspace();
    const [busy, late] = [await w.saved("seo-ai-visibility"), await w.saved("seo-ai-visibility")];
    const first = started(await w.start(busy));
    started(await w.start(busy));
    expect(await w.start(late)).toEqual({ waiting: {
      workflowId: late, retryOf: null, requestedAt: w.now(), reason: "awaiting-results", month: "2026-11",
      nextMonthAt: "2026-12-01T00:00:00.000Z", extra: { cents: IMPROVEMENT, answer: null },
    } });
    // A run without a result has an unknown cost. Time alone frees nothing.
    w.clock("2026-11-30T23:00:00.000Z");
    await w.look();
    expect(await w.runs(late)).toEqual([]);
    await w.finish(busy, first.id);
    expect((await w.waiting())[0]!.reason).toBe("room");
    await Promise.all([w.look(), w.look()]);
    expect(await w.runs(late)).toMatchObject([{ source: "manual", createdAt: "2026-11-30T23:00:00.000000Z" }]);
    expect(await w.waiting()).toEqual([]);
  });

  it("asks once for a workflow however often it is requested, and stops when its product is gone", async () => {
    const w = await workspace();
    const [busy, late] = [await w.saved("seo-ai-visibility"), await w.saved("seo-ai-visibility")];
    const runs = [started(await w.start(busy)), started(await w.start(busy))];
    for (const _ of [1, 2, 3]) expect((await w.start(late)).waiting).toBeDefined();
    expect(await w.waiting()).toHaveLength(1);
    await w.call.write(tx => tx.execute("UPDATE noticeos.assets SET status='retired' WHERE workspace_id=$1::uuid AND asset_id=$2", [tx.workspaceId, ASSET]));
    for (const run of runs) await w.finish(busy, run.id);
    await w.look();
    expect(await w.waiting()).toEqual([]);
    expect(await w.runs(late)).toEqual([]);
  });
});

describe("a failed run", () => {
  it("keeps its repeat, then releases only the steps that can no longer happen", async () => {
    const w = await workspace();
    const [busy, other] = [await w.saved("seo-ai-visibility"), await w.saved("seo-ai-visibility")];
    const first = started(await w.start(busy));
    started(await w.start(other));
    await w.finish(busy, first.id, "failed");
    expect((await w.capacity()).used).toBe(2 * IMPROVEMENT);
    expect((await w.start(other)).waiting).toBeDefined();
    const again = started(await w.start(busy, first.id));
    expect((await w.capacity()).used).toBe(2 * IMPROVEMENT);
    await w.finish(busy, again.id, "failed");
    // Both attempts stay counted. Their check and undo do not.
    expect((await w.capacity()).used).toBe(IMPROVEMENT + 170 + 150);
  });

  it("settles once: the same result again changes nothing and another is refused", async () => {
    const w = await workspace();
    const id = await w.saved("seo-ai-visibility");
    const run = started(await w.start(id));
    await w.finish(id, run.id);
    const { used } = await w.capacity();
    await w.finish(id, run.id);
    await expect(w.finish(id, run.id, "failed")).rejects.toMatchObject({ code: "analysis_result_already_recorded" });
    expect((await w.capacity()).used).toBe(used);
  });
});

describe("weekly search reviews", () => {
  it("keep their capacity when improvements want the rest of the month", async () => {
    const w = await workspace();
    w.clock("2026-12-01T10:00:00.000Z");
    const [review, improve] = [await w.saved("weekly-search-review", MONDAY), await w.saved("seo-ai-visibility")];
    started(await w.start(improve));
    // $8.88 is left, and the four Mondays still due keep $4.40 of it.
    expect((await w.start(improve)).waiting).toMatchObject({ reason: "kept-for-checks", extra: { cents: IMPROVEMENT } });
    for (const day of ["07", "14", "21", "28"]) {
      w.clock(`2026-12-${day}T09:00:20.000Z`);
      const run = started(await w.weekly(review, `2026-12-${day}T09:00:00.000Z`));
      expect(run).toMatchObject({ source: "weekly", evidence: { asOf: `2026-12-${day}T09:00:00.000Z` } });
      await w.finish(review, run.id);
    }
    await w.look();
    expect(await w.runs(improve)).toHaveLength(2);
  });

  it("that are due and have not started yet keep their capacity too", async () => {
    const w = await workspace();
    const [review, improve] = [await w.saved("weekly-search-review", MONDAY), await w.saved("seo-ai-visibility")];
    const { included } = await w.capacity();
    const kept = async (at: string) => { w.clock(at); return (await w.capacity()).kept; };
    expect(await kept("2026-12-28T08:59:00.000Z")).toBe(110);
    expect(await kept("2026-12-28T09:00:20.000Z")).toBe(110);
    started(await w.start(improve));
    started(await w.weekly(review, "2026-12-28T09:00:00.000Z"));
    expect(await w.capacity()).toMatchObject({ kept: 0, used: IMPROVEMENT + 110, included });
  });

  it("that miss their time start with that day's reports, before improvements that waited longer", async () => {
    const w = await workspace();
    w.clock("2026-12-28T08:00:00.000Z");
    const [improve, later, review] = [await w.saved("seo-ai-visibility"), await w.saved("seo-ai-visibility", MONDAY), await w.saved("weekly-search-review", MONDAY)];
    const runs = [started(await w.start(improve)), started(await w.start(improve))];
    expect((await w.start(improve)).waiting).toBeDefined();
    for (const run of runs) for (let last = run, i = 0; i < 3; i++) {
      await w.finish(improve, last.id, "failed");
      if (i < 2) last = started(await w.start(improve, last.id));
    }
    expect((await w.capacity()).used).toBe(2 * (170 + 150 + 150));
    w.clock("2026-12-28T09:00:20.000Z");
    expect((await w.weekly(later, "2026-12-28T09:00:00.000Z")).waiting).toMatchObject({ extra: null });
    started(await w.weekly(review, "2026-12-28T09:00:00.000Z"));
    expect((await w.waiting()).map(item => item.workflowId)).toEqual([improve, later]);
  });

  it("are cancelled by a pause, as a time that is due would be", async () => {
    const w = await workspace();
    w.clock("2026-12-28T09:00:20.000Z");
    const [busy, late] = [await w.saved("seo-ai-visibility"), await w.saved("seo-ai-visibility", MONDAY)];
    for (const _ of [1, 2]) started(await w.start(busy));
    await w.weekly(late, "2026-12-28T09:00:00.000Z");
    expect(await w.waiting()).toHaveLength(1);
    const { workflow } = await readAnalysisWorkflow(w.call, late, w.now);
    const paused = await setAnalysisWorkflowEnabled(w.call, late, false, workflow.version);
    expect(await w.waiting()).toEqual([]);
    await setAnalysisWorkflowEnabled(w.call, late, true, paused.version);
    await w.call.write(tx => tx.execute("UPDATE noticeos.analysis_workflows SET updated_at='2026-12-28T10:00:00Z' WHERE workspace_id=$1::uuid AND workflow_id=$2::uuid", [tx.workspaceId, late]));
    expect(await w.waiting()).toEqual([]);
  });
});

describe("the owner's answer to extra work", () => {
  async function full() {
    const w = await workspace();
    const [busy, late] = [await w.saved("seo-ai-visibility"), await w.saved("seo-ai-visibility")];
    for (const _ of [1, 2]) started(await w.start(busy));
    await w.start(late);
    const answer = (value: "approved" | "declined", change: object = {}) =>
      answerExtraAgentWork(w.call, late, { retryOf: null, month: "2026-11", cents: IMPROVEMENT, answer: value, ...change }, OWNER, w.now);
    return { ...w, busy, late, answer };
  }

  it("starts the one run it was for, once, and leaves the included balance and every other run as they were", async () => {
    const w = await full();
    await w.start(w.busy);
    const before = await w.capacity();
    const [one, two] = await Promise.all([w.answer("approved"), w.answer("approved").catch(error => error as { code: string })]);
    const run = started("code" in one ? two as AnalysisStart : one);
    expect(run).toMatchObject({ workflowId: w.late, source: "manual" });
    expect(await w.runs(w.late)).toHaveLength(1);
    expect(await w.capacity()).toEqual(before);
    expect((await w.waiting()).map(item => [item.workflowId, item.extra?.answer])).toEqual([[w.busy, null]]);
    expect((await w.document())!.allowed).toEqual([{ runId: run.id, month: "2026-11", cents: IMPROVEMENT, at: w.now(), by: OWNER.principalId }]);
    // The answer is spent: another run of the same workflow has to be asked for again.
    expect((await w.start(w.late)).waiting).toMatchObject({ extra: { cents: IMPROVEMENT, answer: null } });
  });

  it("writes nothing but the run and the record of agent work", async () => {
    const w = await full();
    const others = () => w.call.read(tx => tx.query(`SELECT document_key, version FROM noticeos.config_documents
      WHERE workspace_id=$1::uuid AND document_key<>$2 ORDER BY 1`, [tx.workspaceId, AGENT_CAPACITY_KEY]));
    const settings = await others(), saved = (await readAnalysisWorkflow(w.call, w.late, w.now)).workflow;
    const run = started(await w.answer("approved"));
    expect(await others()).toEqual(settings);
    expect((await readAnalysisWorkflow(w.call, w.late, w.now)).workflow).toEqual(saved);
    expect(run.workflow).toEqual(saved);
  });

  it("leaves the run waiting when declined, until included work has room", async () => {
    const w = await full();
    expect((await w.answer("declined")).waiting).toMatchObject({ extra: { cents: IMPROVEMENT, answer: "declined" } });
    await w.answer("declined");
    await expect(w.answer("approved")).rejects.toMatchObject({ code: "analysis_extra_answered" });
    // Asking for the run again does not ask the owner again.
    expect((await w.start(w.late)).waiting).toMatchObject({ extra: { answer: "declined" } });
    await w.look();
    expect(await w.runs(w.late)).toEqual([]);
    expect(await w.waiting()).toHaveLength(1);
    w.clock("2026-12-01T00:00:00.000Z");
    await w.look();
    expect(await w.runs(w.late)).toHaveLength(1);
    expect((await w.document())!.allowed).toEqual([]);
  });

  it("does not outlive its month or cover another amount", async () => {
    const w = await full();
    await expect(w.answer("approved", { cents: IMPROVEMENT + 1 })).rejects.toMatchObject({ code: "analysis_extra_changed" });
    await expect(w.answer("approved", { retryOf: "00000000-0000-4000-8000-0000000000aa" })).rejects.toMatchObject({ code: "analysis_extra_closed" });
    await w.answer("declined");
    w.clock("2026-12-01T00:00:00.000Z");
    await expect(w.answer("approved")).rejects.toMatchObject({ code: "analysis_extra_expired" });
    // November's answer says nothing about December.
    for (const _ of [1, 2]) started(await w.start(w.busy));
    expect(await w.waiting()).toMatchObject([{ workflowId: w.late, month: "2026-12", extra: { cents: IMPROVEMENT, answer: null } }]);
  });
});
