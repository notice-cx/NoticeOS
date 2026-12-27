import { translateAlert } from "./alert-language";
import type { AssetDetailPayload, HandoffTask } from "./asset-detail";
import { isFindingTask } from "./finding-task";
import { corrections, type ActiveCorrection, type audiences, type PausedTask } from "./product-goal";

type NamedAudience = Exclude<typeof audiences[number], "Everyone"> | "People on computers";
type Scope = Pick<ActiveCorrection, "audience" | "reason">;

export interface Work {
  title: string | null;
  /** The people the work names. Empty when it names nobody, which can include anyone. */
  audiences: readonly NamedAudience[];
  /** `harm` is a current customer problem. null: its finding or alert is no
   * longer on the page, so what it would change is unknown. */
  concern: "harm" | "risk" | "improvement" | null;
}
export type QueuedTask = Work & { taskId: string };

const visitors = "(?:visitors?|users?|customers?|readers?|people)";
const names: readonly (readonly [NamedAudience, RegExp])[] = [
  ["People on phones", /\b(?:mobiles?|smartphones?|iphones?|android|ios|phones?(?!\s+(?:numbers?|calls?|fields?)))\b/iu],
  ["People on computers", /\b(?:desktops?|laptops?)\b/iu],
  ["First-time visitors", new RegExp(`\\b(?:first[- ]time|new) ${visitors}\\b`, "iu")],
  ["Returning visitors", new RegExp(`\\b(?:returning|repeat) ${visitors}\\b|\\brepeat (?:visits?|use)\\b`, "iu")],
];
export function namedAudiences(text: string): NamedAudience[] {
  return names.flatMap(([audience, pattern]) => pattern.test(text) ? [audience] : []);
}

/** Work that names only other people is left alone. Work that names nobody might include them. */
export function appliesTo(correction: Pick<Scope, "audience">, work: Pick<Work, "audiences">): boolean {
  return correction.audience === "Everyone" || work.audiences.length === 0 || work.audiences.includes(correction.audience);
}

/** The check a correction asks for itself. */
export function correctionCheck({ audience, reason }: Scope): string {
  return `${audience} · ${corrections[reason].next}`;
}

/** Which tasks wait for a correction, and why. It is worked out on every read, so
 * a task continues once the correction is undone or ends. Pausing is all it can
 * do: nothing here starts, approves or releases work. */
export function pauseConflicts<T extends QueuedTask>(correction: Scope | null, tasks: readonly T[]) {
  const paused: PausedTask[] = [];
  const continuing: T[] = [];
  for (const task of tasks) {
    // A report of trouble agrees with "people get stuck": looking into it is the correction's own check.
    const agrees = task.concern === "harm" || (correction?.reason === "obstacle" && task.concern === "risk");
    if (!correction || agrees || !appliesTo(correction, task)) {
      continuing.push(task);
      continue;
    }
    const { label, hold } = corrections[correction.reason];
    const unnamed = correction.audience !== "Everyone" && !task.audiences.length
      ? ` It doesn’t say who it affects, so it could include ${correction.audience.toLowerCase()}.` : "";
    paused.push({ taskId: task.taskId, title: task.title, why: `${label}. ${hold}${unnamed}` });
  }
  return { paused, continuing };
}

type Evidence = Pick<AssetDetailPayload, "flags"> & Partial<Pick<AssetDetailPayload, "executive" | "handoffTasks">>;

/** The finding or alert a task or a suggestion is about. */
export function describeWork({ flags, executive }: Evidence, source: Pick<HandoffTask, "kind" | "key" | "rule">): Work {
  if (source.kind === "alert") {
    const open = flags.open.find(flag => String(flag.id) === source.key);
    const flag = open ?? [...flags.snoozed, ...flags.notCurrent, ...flags.history].find(row => String(row.id) === source.key);
    const title = flag ? translateAlert(flag).headline : null;
    const declined = open?.liveness.state === "awaiting-decision" && open.liveness.verdict === "kill_confirmed";
    return { title, audiences: namedAudiences(title ?? ""),
      concern: !open || open.kind !== "anomaly" ? null : declined || open.severity === "error" ? "harm" : "risk" };
  }
  const finding = executive?.items.find(item => isFindingTask(source, item));
  if (!finding) return { title: source.kind === "finding" ? null : source.key, audiences: namedAudiences(source.key), concern: null };
  return { title: finding.title, audiences: namedAudiences(`${finding.title} ${finding.summary}`),
    concern: finding.kind === "warning" ? "risk" : "improvement" };
}

/** The open tasks filed from this product's findings and alerts. null when its task list was not read. */
export function queuedTasks(data: Evidence): QueuedTask[] | null {
  return data.handoffTasks?.filter(task => task.status === "open")
    .map(task => ({ taskId: task.taskId, ...describeWork(data, task) })) ?? null;
}
