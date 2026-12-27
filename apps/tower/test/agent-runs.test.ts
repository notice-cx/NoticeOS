import { describe, expect, it } from "vitest";
import { AGENT_SILENT_MS, agentBrief, agentRefusal, applyRunCommand, closedTaskState, isRunControl, newRunControl, noteAgentCall, personRefusal, replaceRun,
  runControls, runControlView, runState, WORK_STATES, type AgentRun, type RunControl } from "../shared/agent-runs";

const NOW = Date.parse("2026-01-05T12:00:00Z"), MIN = 60_000;
const OWNER = "person-1";
const first = { clientId: "client-1", principalId: OWNER }, second = { clientId: "client-2", principalId: OWNER }, stranger = { clientId: "client-3", principalId: "person-2" };
const running = { all: false, products: [] as string[] };
const opened = (agent = first, at = NOW) => noteAgentCall(newRunControl(), agent, at)!;
const stop = (control: RunControl) => applyRunCommand(control, { action: "stop" }, OWNER, NOW)!;
const run = (control: RunControl, change: Partial<AgentRun> = {}) => ({ outcome: null, finishedBy: null, products: ["example.com"], workflowEnabled: true, control: runControlView(control, OWNER), ...change });
const state = (control: RunControl, change: Partial<AgentRun> = {}, pause = running, now = NOW) => runState(run(control, change), pause, now);
const refused = (control: RunControl, assignment: number, agent = first, outcome = "no-action", paused = false) =>
  agentRefusal(control, paused, { assignment, agent, outcome })?.code ?? null;
const byAgent = { outcome: "failed", finishedBy: { kind: "agent", clientId: "client-1", own: true } } as const;

describe("what a run's state may claim", () => {
  it("separates waiting, reported, silent and paused work", () => {
    expect(state(newRunControl())).toBe("waiting");
    expect(state(opened())).toBe("working");
    expect(state(opened(), {}, running, NOW + AGENT_SILENT_MS)).toBe("working");
    expect(state(opened(), {}, running, NOW + AGENT_SILENT_MS + 1)).toBe("stale");
    expect(state(opened(), {}, running, NOW - 1)).toBe("stale");
    expect(state(opened(), {}, { all: true, products: [] })).toBe("paused");
    expect(state(opened(), {}, { all: false, products: ["example.com"] })).toBe("paused");
    expect(state(opened(), {}, { all: false, products: ["example.test"] })).toBe("working");
  });

  it("keeps a stop a request until the agent that was working answers it", () => {
    const asked = stop(opened());
    expect(state(asked)).toBe("stop-requested");
    expect(state(asked, {}, running, NOW + 90 * 86_400_000)).toBe("stop-requested");
    expect(state(asked, {}, { all: true, products: [] })).toBe("stop-requested");
    expect(state(asked, byAgent)).toBe("stopped");
    expect(state(asked, { ...byAgent, finishedBy: { ...byAgent.finishedBy, kind: "person" } })).toBe("failed");
    expect(state(opened(), byAgent)).toBe("failed");
    // One answer cannot speak for a second agent that opened the same work.
    expect(state(stop(noteAgentCall(opened(), second, NOW)!), byAgent)).toBe("failed");
  });

  it("calls a result reported, and only an outcome check verified", () => {
    expect(WORK_STATES[state(opened(), { outcome: "findings" })].label).toBe("Reported finished");
    expect([undefined, null, "inconclusive", "unmeasurable", "ship_confirmed", "kill_confirmed"].map(outcome =>
      closedTaskState(outcome === undefined ? undefined : { outcome: outcome as null })))
      .toEqual(["reported", "reported", "reported", "reported", "verified", "missed"]);
  });
});

describe("who may finish a run", () => {
  it("refuses every write made under an earlier assignment", () => {
    const over = applyRunCommand(opened(), { action: "take-over" }, OWNER, NOW)!;
    expect(over).toMatchObject({ assignment: 2, holder: "person", seen: null, earlier: first });
    for (const assignment of [1, 2]) expect(refused(over, assignment)).toBe("analysis_run_reassigned");
    expect(personRefusal(over, 1)?.code).toBe("analysis_run_reassigned");
    expect(personRefusal(over, 2)).toBeNull();

    const handed = applyRunCommand(over, { action: "hand-over", direction: "Look at phones first.", agent: second }, OWNER, NOW)!;
    expect(refused(handed, 3)).toBe("analysis_run_reassigned");
    expect(refused(handed, 2, second)).toBe("analysis_run_reassigned");
    expect(refused(handed, 3, { ...second, principalId: "person-2" })).toBe("analysis_run_reassigned");
    expect(refused(handed, 3, second)).toBeNull();
    expect(noteAgentCall(handed, first, NOW)).toBeNull();

    const retried = replaceRun(handed, OWNER, "run-2", NOW);
    expect(refused(retried, retried.assignment, second)).toBe("analysis_run_reassigned");
    expect(personRefusal(retried, retried.assignment)?.code).toBe("analysis_run_reassigned");
    for (const action of ["stop", "take-over"] as const) expect(applyRunCommand(retried, { action }, OWNER, NOW)).toBeNull();
  });

  it("takes only the working agent's confirmation after a stop request", () => {
    const asked = stop(opened());
    expect(refused(asked, 1)).toBe("analysis_run_stop_requested");
    expect(refused(asked, 1, first, "failed")).toBeNull();
    expect(refused(asked, 1, first, "failed", true)).toBeNull();
    expect(refused(asked, 1, second, "failed")).toBe("analysis_run_reassigned");
    expect(noteAgentCall(asked, second, NOW)).toBeNull();
    expect(personRefusal(asked, 1)?.code).toBe("analysis_run_stop_requested");
    expect(applyRunCommand(asked, { action: "stop" }, OWNER, NOW + MIN)).toBe(asked);
    // Taking it over ends the wait without claiming that the agent stopped.
    expect(state(applyRunCommand(asked, { action: "take-over" }, OWNER, NOW)!)).toBe("yours");
  });

  it("refuses paused work and says so to the agent", () => {
    expect(refused(opened(), 1, first, "no-action", true)).toBe("agent_work_paused");
    expect(refused(opened(), 1, first, "failed", true)).toBe("agent_work_paused");
    expect(agentBrief(opened(), true, first, false)).toMatchObject({ state: "paused", assignment: 1, instruction: expect.stringContaining("Stop until they resume it") });
    expect(agentBrief(opened(), false, first, false)).toMatchObject({ state: "open", assignment: 1 });
    expect(agentBrief(applyRunCommand(opened(), { action: "take-over" }, OWNER, NOW)!, false, first, false)).toMatchObject({ state: "not-yours", assignment: null, direction: null });
    expect(agentBrief(opened(), false, first, true)).toMatchObject({ state: "finished", assignment: null });
  });
});

describe("what a person sees and can do", () => {
  it("offers only controls the server carries out", () => {
    const over = applyRunCommand(opened(), { action: "take-over" }, OWNER, NOW)!;
    expect(runControls(run(opened()))).toEqual(["stop", "take-over", "hand-over", "retry"]);
    expect(runControls(run(stop(opened())))).toEqual(["take-over", "hand-over", "retry"]);
    expect(runControls(run(over))).toEqual(["hand-over", "retry"]);
    expect(runControls(run(over, { workflowEnabled: false }))).toEqual(["hand-over"]);
    expect(runControls(run(replaceRun(over, OWNER, "run-2", NOW)))).toEqual([]);
    expect(runControls(run(opened(), { outcome: "failed" }))).toEqual(["retry"]);
    expect(runControls(run(opened(), { outcome: "findings" }))).toEqual([]);
  });

  it("names no other person's agent", () => {
    const view = runControlView(opened(stranger), OWNER);
    expect(view.seen).toEqual({ clientId: null, own: false, at: NOW });
    expect(JSON.stringify(view)).not.toContain("client-3");
    expect(JSON.stringify(view)).not.toContain("person-2");
  });

  it("counts each agent once and notes a repeated call at most once a minute", () => {
    let control = opened();
    expect(noteAgentCall(control, first, NOW + MIN - 1)).toBeNull();
    for (let turn = 1; turn < 9; turn++) control = noteAgentCall(control, turn % 2 ? second : first, NOW + turn * MIN)!;
    expect(control.events).toHaveLength(2);
    expect(runControlView(control, OWNER).openers).toBe(2);
  });

  it("reads back what it saves and refuses a body it does not know", () => {
    const saved = stop(opened());
    expect(isRunControl(JSON.parse(JSON.stringify(saved)))).toBe(true);
    for (const change of [{ assignment: 0 }, { holder: "anyone" }, { stop: { at: "now", by: OWNER } }, { agent: { clientId: "" } }, { events: [{}] }, { seen: undefined }])
      expect(isRunControl({ ...saved, ...change }), JSON.stringify(change)).toBe(false);
  });
});
