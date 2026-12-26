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
    if (row.status === "closed") {
      row.closedBy = row.assignee;
      row.closedModel = row.assigneeModel;
    }
    tasks.push(row);
    return row;
  }
  function decision(product: keyof typeof products, key: string, title: string, question: string, context: string,
    detail: string, holdDetail: string,
    approve: string, hold: string, followUp: string, priority: number, createdAt: string) {
    const ask = task(product, key, title, context, {
      issueType: "decision", createdAt, status: "open", labels: ["human"], ready: true, priority,
      assignee: null, assigneeModel: null, metadata: null, startedAt: null, proposalVersion: key + "-1",
      choices: { question, options: [{ key: "a", label: approve, detail, recommended: true }, { key: "b", label: hold, detail: holdDetail }] },
    });
    const test = task(product, "test", followUp, detail, { createdAt, status: "blocked", startedAt: null, priority,
      dependencies: [{ id: ask.id, type: "blocks", title: ask.title, status: "open" }] });
    return [ask, test].map(({ id, title, status }) => ({ id, title, status, type: "related" }));
  }

  const mapTasks = decision("tn", "map1", "Review the Bluff Trail map test", "Move the map above the directions?",
    "Trail Notes publishes hiking guides. The Bluff Trail guide had **8,000 visits** in the four weeks before the redesign and **6,000** in the four weeks after. The drop alone doesn’t tell us why.",
    "Hikers scroll past three stops to find the map. Show it first on the Bluff Trail guide for 28 days and see if visits rise from 6,000 to 6,600.", "Leave the map below the directions. The agent will keep checking which searches brought fewer hikers to the guide.",
    "Test the map first", "Keep directions first", "Test a map above the directions on Bluff Trail", 0, ago(7 * 60 + 5));
  const guideTasks = decision("pw", "help", "Review a fix for the broken link on Pinwell’s welcome page", "Replace the broken link to the guide on saving papers?",
    "Pinwell helps readers organize research papers. The welcome page links to a missing guide on saving papers from a browser. The agent found a replacement and confirmed it opens.",
    "Pinwell’s welcome page sends new readers to a missing page. Link to the working guide and check that it opens on a phone and a computer.", "Leave the link as it is. New readers will still see “Page not found” when they open the guide.",
    "Use the new guide", "Keep the current link", "Fix the welcome page link to the guide on saving papers", 1, ago(26 * 60 + 2));
  task("tn", "search", "Find which searches brought fewer hikers to Bluff Trail", "Compare the searches that brought hikers to Bluff Trail before and after the redesign. Check whether other trail guides saw the same drop.", {
    createdAt: ago(67), startedAt: ago(34), updatedAt: ago(3),
  });
  task("pw", "saves", "Check that saved papers reach the library", "Save a research paper to a collection in Pinwell on a computer. Open the same collection on a phone and check that the paper appears.", {
    createdAt: ago(51), startedAt: ago(18), updatedAt: ago(2),
  });

  const comments: Seed["comments"] = new Map();
  function completed(product: keyof typeof products, key: string, title: string, hours: number, minutes: number,
    result: string, notes: string[], description = "") {
    const end = hours * 60;
    const row = task(product, key, title, description, {
      status: "closed", createdAt: ago(end + minutes + 30), startedAt: ago(end + minutes),
      closedAt: ago(end), updatedAt: ago(end), resolution: "done", closeReason: result, comments: notes.length,
    });
    comments.set(row.id, notes.map((text, index) => ({
      id: `${row.id}-${index + 1}`, author: row.assignee!, text,
      createdAt: ago(end + Math.round(minutes * (notes.length - index) / (notes.length + 1))),
    })));
    return row;
  }

  const plan = completed("tn", "done", "Plan a test to increase visits to the Bluff Trail guide", 7, 38,
    "Hikers scroll past three stops to find the map. I proposed showing it first for 28 days and asked you to review the test. The goal is 6,600 visits, up from 6,000.",
    [
      "I compared 28 full days on each side of the redesign. I left out launch day because hikers saw both layouts.",
      "The numbers don’t tell us why visits fell. I designed the test to move only the map and keep the directions unchanged.",
    ],
    "### Visits fell 25% after the redesign\n\n" +
    "| 4 weeks before | 4 weeks after | Change |\n| --- | --- | --- |\n| **8,000** | **6,000** | **−2,000** |");
  plan.dependencies = mapTasks;
  const guideCheck = completed("pw", "done", "Check the new guide to saving research papers", 26, 12,
    "I opened the new guide on a phone and a computer. I sent the working link for review before changing Pinwell’s welcome page.",
    ["I followed the link from the help index and checked that the guide covers saving papers from a browser."]);
  guideCheck.dependencies = guideTasks;
  completed("tn", "phone", "Check how far hikers scroll to see the Bluff Trail map", 32, 19,
    "On a phone, the map sits below the first three stops. I recorded where it appears so we can compare a layout with the map first.",
    ["I opened the hiking guide on a phone and followed the directions from the trailhead."]);
  completed("pw", "link", "Check the broken link on Pinwell’s welcome page", 44, 16,
    "I confirmed that “Save from the web” opens a missing page and found a working guide in the help index.",
    ["I followed the link as a new reader, then checked the help index for the same guide."]);
  completed("tn", "route", "Check the stops on the Bluff Trail map", 81, 47,
    "I matched every stop in the hiking directions to a pin on the map. No pins were missing.",
    ["I compared the pin labels with the names in the directions, starting at the trailhead."]);
  completed("pw", "guide", "Review the instructions for saving a paper", 121, 24,
    "I picked the browser guide for new readers. It shows how to save a paper from a web page and choose a collection in Pinwell.",
    ["I followed each guide from the point where a reader opens a paper in a browser."]);
  return { projects, tasks, fields: new Map(), comments };
}
