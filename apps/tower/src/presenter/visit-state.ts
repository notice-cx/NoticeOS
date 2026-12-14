// The public workspace has no write authority. Each tab replays only its
// own choices against the same fictional observations.
export const experiments = {
  tn: { metric: "visits", before: 6000, goal: 6600, weeks: [1590, 1575, 1550, 1525],
    change: "Moved the map above directions on one route", finding: "Three coastal routes account for 1,400 of the 2,000 lost visits. All three put the map last." },
  lb: { metric: "exports", before: 840, goal: 920, weeks: [231, 247, 255, 267],
    change: "Added Export beside the brief title", finding: "42 of 60 people who opened the menu exported a brief. Most readers never opened it." },
  wp: { metric: "saves", before: 96, goal: 108, weeks: [19, 22, 22, 24],
    change: "Tried a smaller Save button on recipe photos", finding: "Saves per 1,000 visits held steady after the holidays. Most of the drop came from fewer visits." },
  fr: { metric: "completed checks", before: 320, goal: 360, weeks: [84, 90, 94, 97],
    change: "Added a reminder to unfinished checklists", finding: "New growers skip the final check twice as often on weekends. The product is too new to tell if this will last." },
} as const;
export type Experiment = keyof typeof experiments;
export type Product = Experiment | "pw";
type Pin = "broken" | "checking" | "review" | "fixed" | "saved";
type Plan = "hold" | "study" | "test" | "restore";
export type Action = "pause" | "resume" | "tick" | "week" | "month" | Pin | `${Experiment}:${Plan}`;
type Entry = { day: number; product?: Product; text: string };
type Test = { action: Plan; start: number };
export interface VisitState {
  day: number;
  paused: boolean;
  pin: Pin;
  progress: number;
  plans: Partial<Record<Experiment, Test>>;
  history: Entry[];
}

export const initial: VisitState = { day: 0, paused: false, pin: "broken", progress: 0, plans: {}, history: [] };

export function measure(state: VisitState, id: Experiment) {
  const plan = state.plans[id];
  const { weeks, goal, before, metric } = experiments[id];
  const elapsed = plan ? state.day - plan.start : 0;
  const observed = plan?.action === "test" ? weeks.slice(0, Math.floor(elapsed / 7)) : [];
  const total = observed.reduce<number>((sum, n) => sum + n, 0);
  const result = observed.length < 4 ? null : total >= goal ? "Goal met" : total < before ? "Decline" : "Goal missed";
  const finding = plan?.action === "study" && elapsed >= 7 ? experiments[id].finding : null;
  return { observed, result, finding, total, metric, goal, before, elapsed, action: plan?.action };
}

const pinEvent = {
  broken: "Withdrew permission to check the help link.",
  checking: "Started checking the broken help link.",
  review: "Verified a replacement guide. Waiting for permission to change one link.",
  fixed: "Replaced one link. The saving guide now opens.",
  saved: "Saved a paper through the repaired guide.",
};

const ids = Object.keys(experiments) as Experiment[];

export function apply(state: VisitState, action: string): VisitState {
  const { day, pin, paused, progress } = state;
  const record = (text: string, product?: Product, changes?: Partial<VisitState>): VisitState => ({
    ...state, ...changes, history: [{ day, product, text }, ...state.history],
  });
  if (action === "pause" || action === "resume") {
    if (paused === (action === "pause")) return state;
    return record(paused ? "Resumed agents." : "Paused all agents.", undefined, { paused: !paused });
  }
  if (action === "broken" && pin !== "broken") {
    return record(pin === "fixed" || pin === "saved" ? "Restored the original help link." : pinEvent.broken,
      "pw", { pin: "broken", progress: 0 });
  }
  if (action === "saved" && pin === "fixed") return record(pinEvent.saved, "pw", { pin: "saved" });
  if (paused) return state;
  if (action === "tick" && pin === "checking") {
    return progress < 2 ? { ...state, progress: progress + 1 } :
      record(pinEvent.review, "pw", { pin: "review", progress: 3 });
  }
  if ((action === "checking" && pin === "broken") || (action === "fixed" && pin === "review")) {
    return record(pinEvent[action], "pw", { pin: action });
  }
  if (action === "week" || action === "month") {
    const next = { ...state, day: day + (action === "week" ? 7 : 28) };
    const completed: Entry[] = [];
    for (const id of ids) {
      const before = measure(state, id);
      const after = measure(next, id);
      if (!before.result && after.result) completed.push({ day: next.day, product: id,
        text: `${after.result} · ${after.total.toLocaleString("en-US")} ${after.metric} over 28 days.` });
      if (!before.finding && after.finding) completed.push({ day: next.day, product: id, text: after.finding });
    }
    return { ...next, history: [...completed, ...state.history] };
  }
  const id = ids.find(key => action.startsWith(key + ":"));
  if (!id) return state;
  const previous = state.plans[id];
  function change(product: Experiment, plan: Plan, text: string) {
    return record(text, product, { plans: { ...state.plans, [product]: { action: plan, start: day } } });
  }
  if (action === id + ":restore" && previous?.action === "test") {
    return change(id, "restore", "Restored the original version and stopped the test.");
  }
  if (previous?.action === "test" || previous?.action === "restore") return state;
  if (action === id + ":test") return change(id, "test", experiments[id].change + ".");
  if (action === id + ":study" && previous?.action !== "study") {
    return change(id, "study", "Started a read-only investigation. Nothing shipped.");
  }
  if (action === id + ":hold" && previous?.action !== "hold") {
    return change(id, "hold", "Put the change on hold. No agent is assigned.");
  }
  return state;
}

export function replay(saved: string | null): Action[] {
  try {
    const parsed: unknown = JSON.parse(saved ?? "null");
    if (Array.isArray(parsed) && parsed.length <= 4096 &&
      parsed.every(item => typeof item === "string" && /^(?:pause|resume|tick|week|month|broken|checking|fixed|saved|(?:tn|lb|wp|fr):(?:test|study|hold|restore))$/u.test(item))) return parsed;
  } catch { /* An unreadable tab should still open a clean workspace. */ }
  return [];
}
