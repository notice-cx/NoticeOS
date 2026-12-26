import map from "./route-map.svg?no-inline";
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

  const mapTasks = decision("tn", "map1", "Bluff Trail map decision", "Put the Bluff Trail map above the directions?",
    "The share of readers who opened the map fell from **80%** to **60%** after the redesign. Can we reach **66%** by putting the map first?\n\n" +
    "| Test the map first | Keep directions first |\n| --- | --- |\n" +
    `| ![Route map](${map}) | Beach → Bluff → Overlook |\n| Beach → Bluff → Overlook | ![Route map](${map}) |`,
    "Move the preview above the directions for 28 days.", "Leave the guide alone and compare phones with computers.",
    "Test the map first", "Keep directions first", "Test the map preview above the Bluff Trail directions", 0, ago(7 * 60 + 5));
  const guideTasks = decision("pw", "help", "Review a fix for the broken link on Pinwell’s welcome page", "Replace the broken link to the guide on saving papers?",
    "Pinwell helps readers organize research papers. The welcome page links to a missing guide on saving papers from a browser. The agent found a replacement and confirmed it opens.",
    "Pinwell’s welcome page sends new readers to a missing page. Link to the working guide and check that it opens on a phone and a computer.", "Leave the link as it is. New readers will still see “Page not found” when they open the guide.",
    "Use the new guide", "Keep the current link", "Fix the welcome page link to the guide on saving papers", 1, ago(26 * 60 + 2));
  task("tn", "search", "Compare Bluff Trail map opens on phones and computers", "For each device, compare the share of Bluff Trail guide readers who opened the full map before and after the redesign. Count each reader once per period. Check whether the drop was larger on phones.", {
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

  const plan = completed("tn", "done", "Plan a test to help hikers find the Bluff Trail map", 7, 38,
    "The redesign put the map preview below three stops. I sent you a plan to test it above the directions for 28 days. The goal is for 66% of readers to open the full map, up from 60%.",
    [
      "I compared 28 days before and after the redesign. Each period had 10,000 guide readers. I counted each reader once, even if they opened the full map several times.",
      "I checked the guide on a phone. The drop alone can’t tell us why fewer hikers opened the map. My plan changes only where the preview appears.",
    ],
    "### Full map opens per 10,000 guide readers\n\n" +
    "| 4 weeks before | 4 weeks after | Change |\n| --- | --- | --- |\n| **8,000** | **6,000** | **−2,000** |");
  plan.dependencies = mapTasks;
  const guideCheck = completed("pw", "done", "Check the new guide to saving research papers", 26, 12,
    "I opened the new guide on a phone and a computer. I sent the working link for review before changing Pinwell’s welcome page.",
    ["I followed the link from the help index and checked that the guide covers saving papers from a browser."]);
  guideCheck.dependencies = guideTasks;
  completed("tn", "phone", "Check how hikers open the Bluff Trail map on a phone", 32, 19,
    "I scrolled past the first three stops to reach the preview. Tapping it opened the full map.",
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
