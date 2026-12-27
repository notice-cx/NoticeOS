import { describe, expect, it } from "vitest";
import { workflowsAnswer } from "@/routes/WorkflowsRoute";
import type { WorkflowState } from "@shared/workflows";

const rows = (...states: WorkflowState[]) => states.map((state) => ({ state, failed: state === "failed" }));

describe("the Workflows index's one answer", () => {
  it("puts known failures first and leaves unknown states out of their count", () => {
    expect(workflowsAnswer(rows("failed", "unknown", "succeeded", "succeeded", "never"), "workflows"))
      .toEqual({ answer: "1 of 5 workflows failed", detail: "1 unknown · 2 succeeded · 1 no runs", mark: "failed" });
  });

  it("still counts a known failure once no state can be confirmed", () => {
    const silent = [{ state: "unknown", failed: true }, { state: "unknown", failed: false }] as const;
    expect(workflowsAnswer(silent, "operations", "The scheduler hasn’t reported recently"))
      .toEqual({ answer: "1 of 2 operations failed", detail: "1 unknown", mark: "failed" });
  });

  it("says the status is unknown, not that everything needs attention", () => {
    expect(workflowsAnswer(rows("unknown", "unknown"), "workflows", "The scheduler hasn’t reported recently"))
      .toEqual({ answer: "Workflow status is unknown", detail: "The scheduler hasn’t reported recently", mark: "unknown" });
    expect(workflowsAnswer(rows("unknown", "succeeded"), "operations"))
      .toEqual({ answer: "Status unknown for 1 of 2 operations", detail: "1 unknown · 1 succeeded", mark: "unknown" });
  });

  it("says nothing needs attention when nothing failed or went unconfirmed", () => {
    expect(workflowsAnswer(rows("running", "succeeded", "paused"), "operations").mark).toBe("clear");
  });

  it("names an empty install rather than claiming all is well", () => {
    expect(workflowsAnswer([], "workflows").mark).toBe("empty");
  });
});
