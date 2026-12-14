import type { createFixtureTasksApi } from "@notice-cx/ntasks-ui/fixture";

export type Seed = ReturnType<typeof createFixtureTasksApi>["state"];
export type Row = Seed["tasks"][number];

const products = {
  tn: ["trailnotes.example", "Trail Notes"],
  pw: ["pinwell.example", "Pinwell"],
  lb: ["lightbrief.example", "Light Brief"],
  wp: ["weeknightpantry.example", "Weeknight Pantry"],
  fr: ["freshrows.example", "Fresh Rows"],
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
    const agent = product === "pw" || product === "fr" ? "Claude" : "Codex";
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
    task(product, "test", followUp, detail, { status: "blocked", priority,
      dependencies: [{ id: ask.id, type: "blocks", title: ask.title, status: "open" }] });
  }

  decision("tn", "map1", "Test the route map on Bluff Trail", "Move the map above the directions?",
    "Bluff Trail visits fell from **8,000 to 6,000** after the redesign. Hikers now scroll past three stops to reach the map.",
    "Run a 28-day test on Bluff Trail. Check whether visits reach 6,600.", "Leave the route as it is and put the test on hold.",
    "Test the map first", "Keep directions first", "Test a map above the directions on Bluff Trail", 0);
  decision("pw", "help", "Help new readers find the guide", "Replace the broken help link?",
    "New readers hit a missing page when they open help. The agent checked the replacement guide and confirmed it opens.",
    "Replace one link and check it again. The signup test keeps running.", "Put the repair on hold. The link will still lead to a missing page.",
    "Use the new guide", "Keep the current link", "Repair the welcome page link and check the guide", 1);
  decision("lb", "pdf1", "Make it easier to export a brief", "Put Export beside the brief title?",
    "Last month, **42 of 60** people who opened the menu exported a brief. Readers who never opened it couldn’t see Export.",
    "Test a button beside the title and measure completed exports.", "Keep the current menu and set the test aside.",
    "Try a visible Export button", "Keep Export in the menu", "Measure exports with the new button", 2);
  task("wp", "save", "Check where recipe saves fell", "Compare saves per visit across the holiday weeks before changing the button.");
  task("fr", "grow", "Compare weekend and weekday checklists", "Check how often new growers finish their first checklist.");
  for (const [product, title, hours, result] of [
    ["tn", "Compare visits on the three busiest coastal trails", 7, "These routes accounted for 1,400 of the 2,000 lost visits."],
    ["pw", "Check that the replacement guide opens", 26, "The new link opened the guide on desktop and phone."],
    ["lb", "Count completed exports from the menu", 48, "42 of the 60 readers who opened the menu exported a brief."],
    ["wp", "Check the recipe collection for missing images", 78, "All 62 recipe cards loaded their photos."],
    ["fr", "Verify the first checklist on a phone", 115, "Every step saved after reopening the checklist."],
  ] as const) {
    task(product, "done", title, "", { status: "closed", createdAt: ago(hours * 60 + 90), startedAt: ago(hours * 60 + 50),
      closedAt: ago(hours * 60), updatedAt: ago(hours * 60), resolution: "done", closeReason: result });
  }
  return { projects, tasks, fields: new Map(), comments: new Map() };
}
