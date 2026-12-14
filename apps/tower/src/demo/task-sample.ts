import type { createFixtureTasksApi } from "@notice-cx/ntasks-ui/fixture";

export type Seed = ReturnType<typeof createFixtureTasksApi>["state"];
export type Row = Seed["tasks"][number];

const products = {
  tn: ["trailnotes.example", "Trail Notes"],
  pw: ["pinwell.example", "Pinwell"],
} as const;

// The fixture includes every task closed during the last seven days.
// Nothing in this board establishes earlier history.
export const SAMPLE_BOARD_DAYS = 7;

export function sampleTasks(now: number): Seed {
  const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
  const projects = Object.entries(products).map(([prefix, [logicalKey, displayName]], index) => ({
    prefix, logicalKey, displayName, projectId: `d8daabdb-8f14-48ae-89ec-00000000000${index}`,
  }));
  const tasks: Row[] = [];
  function task(product: keyof typeof products, key: string, title: string, description: string, rest: Partial<Row> = {}) {
    const agent = product === "pw" ? "Claude" : "Codex";
    const model = agent === "Claude" ? "Claude Sonnet 4" : "GPT-5";
    const row: Row = {
      id: product + "-" + key, project: products[product][0], title, description, issueType: "task",
      status: "in_progress", ready: false, priority: 2, parent: null, labels: [], dependencies: [], comments: 0,
      awaitType: null, acceptance: "", assignee: "agent:" + agent, assigneeModel: model,
      metadata: { noticeos_claimed_model: model }, createdAt: ago(180), startedAt: ago(42), updatedAt: ago(5),
      deferUntil: null, closedAt: null, closeReason: null, ...rest,
    };
    if (row.status === "in_progress") row.lastActivityAt = row.updatedAt;
    tasks.push(row);
    return row;
  }
  function decision(product: keyof typeof products, key: string, title: string, question: string, context: string,
    detail: string, holdDetail: string,
    approve: string, hold: string, followUp: string, priority: number) {
    const ask = task(product, key, title, context, {
      issueType: "decision", status: "open", labels: ["human"], ready: true, priority,
      assignee: null, assigneeModel: null, metadata: null, startedAt: null, proposalVersion: key + "-1",
      choices: { question, options: [{ key: "a", label: approve, detail, recommended: true }, { key: "b", label: hold, detail: holdDetail }] },
    });
    task(product, "test", followUp, detail, { status: "blocked", startedAt: null, priority,
      dependencies: [{ id: ask.id, type: "blocks", title: ask.title, status: "open" }] });
  }

  decision("tn", "map1", "Test the route map on Bluff Trail", "Move the map above the directions?",
    "Bluff Trail visits fell from **8,000 to 6,000** after the redesign. Hikers now scroll past three stops to reach the map.",
    "Run a 28-day test on Bluff Trail. Check whether visits reach 6,600.", "Leave the route as it is and put the test on hold.",
    "Test the map first", "Keep directions first", "Test a map above the directions on Bluff Trail", 0);
  decision("pw", "help", "Help new readers find the guide", "Replace the broken help link?",
    "New readers hit a missing page when they open help. The agent checked the replacement guide and confirmed it opens.",
    "Replace the broken link and verify the guide opens from the welcome page.", "Put the repair on hold. The link will still lead to a missing page.",
    "Use the new guide", "Keep the current link", "Repair the welcome page link and check the guide", 1);
  task("tn", "search", "Find which searches lost visitors", "Compare the searches that brought hikers to Bluff Trail before and after the redesign. Check whether other trail guides saw the same drop.", {
    createdAt: ago(67), startedAt: ago(34), updatedAt: ago(3),
  });
  task("pw", "saves", "Check that saved papers reach the library", "Save a paper from the browser, reopen the library on a phone and check that the paper is in the right collection.", {
    createdAt: ago(51), startedAt: ago(18), updatedAt: ago(2),
  });

  for (const [product, key, title, hours, minutes, result] of [
    ["tn", "done", "Compare four weeks of visits to Bluff Trail", 7, 38,
      "Visits fell from 8,000 before the redesign to 6,000 after it. The figures don’t tell us why."],
    ["pw", "done", "Check that the replacement guide opens", 26, 12,
      "The new guide opened on desktop and phone. The welcome page still points to the old address."],
    ["tn", "phone", "Check where the map appears on a phone", 32, 19,
      "Hikers have to scroll past the first three stops to see the route."],
    ["pw", "link", "Reproduce the missing help page", 44, 16,
      "The welcome page’s link to the browser guide led to a missing page."],
    ["tn", "route", "Check the stops on the Bluff Trail map", 81, 47,
      "Every stop in the directions has a matching pin on the map."],
    ["pw", "guide", "Review the instructions for saving a paper", 121, 24,
      "The browser guide shows how to choose a collection. The desktop guide covers a different workflow."],
  ] as const) {
    task(product, key, title, "", { status: "closed", createdAt: ago(hours * 60 + minutes + 30), startedAt: ago(hours * 60 + minutes),
      closedAt: ago(hours * 60), updatedAt: ago(hours * 60), resolution: "done", closeReason: result });
  }
  return { projects, tasks, fields: new Map(), comments: new Map() };
}
