import { evaluate, mapOpens } from "../../../../scripts/trail-notes-observations.mjs";
import type { Row, Seed } from "./task-sample";

export const trail = "trailnotes.example";
export const mapDecision = "tn-map1";
export const mapTest = "tn-test";
export const buttonDecision = "tn-button";
export const buttonTest = "tn-taps";
export type ReadingDay = 7 | 28;
export type Stage = "waiting" | "held" | "stopped" | 0 | ReadingDay;
export function reading(day: ReadingDay) {
  return evaluate(mapOpens.slice(0, day));
}

export function stage(seed: Seed): Stage {
  const row = seed.tasks.find((t) => t.id === mapTest);
  if (row?.status === "deferred") return "held";
  if (row?.status === "closed") return seed.tasks.some((t) => t.id === buttonDecision) ? 28 : "stopped";
  if (row?.status !== "in_progress") return "waiting";
  return seed.comments.get(mapTest)?.some((note) => note.id === "trail-week") ? 7 : 0;
}

function note(seed: Seed, task: Row, id: string, author: string, text: string, createdAt: string) {
  const notes = seed.comments.get(task.id) ?? [];
  if (notes.some(entry => entry.id === id)) return;
  notes.push({ id, author, text, createdAt });
  seed.comments.set(task.id, notes);
  task.comments = notes.length;
}

export const handoff = [
  {
    name: "Codex",
    text: "Recorded the 28-day test in Ntasks. The goal is to go from 60% to 66% of readers opening the full map.",
  },
  {
    name: "Claude",
    text: "Moved the preview above the directions and checked that tapping it on a phone opens the full map.",
  },
] as const;

export function startTrailTest(seed: Seed, task: Row, at: string) {
  task.title = "Bluff Trail map test";
  task.assignee = "agent:Claude";
  task.assigneeModel = "Claude Sonnet 4";
  task.metadata = { noticeos_claimed_model: task.assigneeModel };
  task.description = "The map now comes first. Measure how many guide readers open the full map over 28 days.";
  for (const { name, text } of handoff) note(seed, task, "trail-" + name, "agent:" + name, text, at);
}

function recommendButton(seed: Seed, at: string) {
  const title = "Test a larger map button on phones";
  const proposal: Row = {
    id: buttonDecision,
    project: trail,
    title,
    issueType: "decision",
    status: "open",
    priority: 0,
    labels: ["human"],
    ready: true,
    parent: null,
    comments: 0,
    acceptance: "",
    awaitType: null,
    createdAt: at,
    updatedAt: at,
    startedAt: null,
    closedAt: null,
    closeReason: null,
    deferUntil: null,
    assignee: null,
    assigneeModel: null,
    metadata: null,
    proposalVersion: "tap-1",
    description:
      "The map comes first, but the link is still small on a phone. Compare the share of phone readers who open the full map with each layout.",
    dependencies: [{ id: mapTest, type: "related", title: "Bluff Trail results after 28 days", status: "closed" }],
    choices: {
      question: "Try a larger map button on phones?",
      options: [
        {
          key: "a",
          recommended: true,
          label: "Test a larger button",
          detail: "Compare the button with the small link for 28 days.",
        },
        { key: "b", label: "Keep the link", detail: "Leave the guide as it is." },
      ],
    },
  };
  seed.tasks.push(proposal, {
    ...proposal,
    id: buttonTest,
    title: "Compare the button and link on phones",
    issueType: "task",
    choices: null,
    proposalVersion: null,
    labels: [],
    status: "blocked",
    ready: false,
    assignee: "agent:Codex",
    assigneeModel: "GPT-5",
    metadata: { noticeos_claimed_model: "GPT-5" },
    dependencies: [{ id: buttonDecision, type: "blocks", title, status: "open" }],
  });
}

// Advance this example's observations only. The fixed workspace clock, other
// products, and visitor comments keep their own times.
export function advanceTrailTest(seed: Seed, day: ReadingDay, at: string) {
  const task = seed.tasks.find((t) => t.id === mapTest);
  if (!task || stage(seed) !== (day === 7 ? 0 : 7)) return false;
  const result = reading(day);
  const count = (n: number) => n.toLocaleString("en-US");
  const summary = `Day ${day} · ${count(result.total)} of ${count(result.readers)} readers opened the full map (${result.openPct}%).`;
  const final = result.verdict !== "early";
  const resultText =
    result.verdict === "met"
      ? "The test reached its 66% goal."
      : `${count(result.target - result.total)} readers short of the 66% goal.`;
  const verdict = final
    ? `${resultText} Next, try a larger map button on phones.`
    : "Wait for all 28 days before deciding what to try next.";
  task.description = summary + " " + verdict;
  task.updatedAt = task.lastActivityAt = at;
  note(seed, task, final ? "trail-result" : "trail-week", "agent:Claude", task.description, at);
  if (final) {
    task.title = "Bluff Trail results after 28 days";
    task.status = "closed";
    task.closedAt = at;
    task.closedBy = task.assignee;
    task.closedModel = task.assigneeModel;
    task.resolution = "done";
    task.closeReason = task.description;
    recommendButton(seed, at);
  }
  return true;
}
