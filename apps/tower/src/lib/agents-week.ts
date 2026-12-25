// The agents' week in four counts and its newest lines: what they are
// building, what they finished this week, what was proven to work, what is
// still being watched. Read by Home and the TV; nothing here fetches.

import { actorIdentity } from "@noticeos/contract/actor-names";
import type { WatchOutcome } from "@shared/asset-detail";
import type { AssetCard, CardWatches } from "@shared/wall";
import { sumWorkWeeks, type WorkPayload } from "@shared/work";
import { isRetired } from "@shared/asset-setup";
import { countOpenChecks, openCheckText, openCheckTiming, type OpenCheckCounts, type OpenCheckTiming } from "@shared/watch-windows";
import { evidenceParts } from "@/lib/agent-work";

export interface AgentsWeekLine {
  title: string;
  /** The site's name; null when the line is about no one site. */
  site: string | null;
  line: string;
  /** A finished task's id: the line opens that task's page. */
  task?: string;
  project?: string;
  /** The line is an overdue check, drawn as a warning. */
  late?: boolean;
}

export interface AgentsWeek {
  /** Tasks in progress across the sites with a task project; null when none has one. */
  building: number | null;
  /** Done so far this week; null when any counted project cannot say. */
  shipped: number | null;
  /** Sites whose newest settled bet worked. */
  proven: number;
  /** Bets still being watched, across every site. */
  watching: number;
  /** Of those, the overdue ones and the ones with no check date. */
  checks: OpenCheckCounts;
  latest: AgentsWeekLine[];
}

export const AGENTS_WEEK_LINES = 3;

/** Each settled outcome in plain words. */
export const OUTCOME_WORDS: Readonly<Record<WatchOutcome, string>> = {
  ship_confirmed: "Worked",
  kill_confirmed: "Did not help",
  inconclusive: "No clear result",
  unmeasurable: "Could not be measured",
};

function pendingLine(nextCheckDate: string | null, nowMs: number): Pick<AgentsWeekLine, "line" | "late"> {
  const timing = openCheckTiming({ nextCheckDate }, nowMs);
  if (timing.state === "undated") return { line: "Still being watched" };
  if (timing.state === "overdue") return { line: "Check overdue", late: true };
  if (timing.days === 0) return { line: "Check due today" };
  return { line: `Next check in ${timing.days} ${timing.days === 1 ? "day" : "days"}` };
}

function watchLine(latest: NonNullable<CardWatches["latest"]>, nowMs: number): Pick<AgentsWeekLine, "line" | "late"> {
  return latest.outcome === null ? pendingLine(latest.nextCheckDate, nowMs) : { line: OUTCOME_WORDS[latest.outcome] };
}

type LateCheck = { card: AssetCard; timing: Extract<OpenCheckTiming, { days: number }> };

/** The overdue check to name first: a final one holds a verdict back, so it
 * goes before an interim one; then the one that has waited longest. */
function mostOverdue(late: readonly LateCheck[]): LateCheck | undefined {
  const rank = ({ timing }: LateCheck) => (timing.check === "final" ? 0 : 1);
  return [...late].sort((a, b) => rank(a) - rank(b) || a.timing.days - b.timing.days)[0];
}

/** A close's evidence as the line under it: its prose, else "Done" when it
 * cites only commits and links. */
function evidenceLine(evidence: string): string {
  const text = evidenceParts(evidence).filter((part) => part.kind === "text").map((part) => part.text);
  return text.length > 0 ? text.join(" · ") : "Done";
}

/** `lines` caps `latest`: three by default; the Agents page and the TV ask for
 * every line, one to show the rest on request, the other to fill its widget. */
export function agentsWeek(cards: readonly AssetCard[], work: WorkPayload | null, nowMs: number, lines = AGENTS_WEEK_LINES): AgentsWeek {
  const withWork = cards.filter((card) => card.work !== null);
  const building = withWork.length === 0 ? null : withWork.reduce((sum, card) => sum + card.work!.inProgress, 0);
  // A site without a task project has no work to count; one with a project
  // but no week is unknown, and makes the total unknown.
  const shipped = sumWorkWeeks(withWork.map((card) => card.work!.weeks))?.done.now ?? null;

  let proven = 0;
  let watching = 0;
  const dated: (AgentsWeekLine & { at: number })[] = [];
  const pending: AgentsWeekLine[] = [];
  const timings: OpenCheckTiming[] = [];
  const late: LateCheck[] = [];
  for (const card of cards) {
    const watches = card.watches;
    if (!watches) continue;
    watching += watches.open;
    for (const check of watches.openChecks ?? []) {
      const timing = openCheckTiming({ ...check, archived: isRetired(card.status) }, nowMs);
      timings.push(timing);
      if (timing.state === "overdue") late.push({ card, timing });
    }
    const latest = watches.latest;
    if (!latest) continue;
    if (latest.outcome === "ship_confirmed" && latest.closedAt !== null) proven += 1;
    const row = { title: "Latest check", site: card.displayName, project: card.id, ...watchLine(latest, nowMs) };
    const at = latest.outcome !== null && latest.closedAt !== null ? Date.parse(latest.closedAt) : Number.NaN;
    if (Number.isFinite(at)) dated.push({ ...row, at });
    else pending.push(row);
  }

  const names = new Map(cards.map((card) => [card.id, card.displayName]));
  for (const project of work?.projects ?? []) {
    for (const event of project.recentWork ?? []) {
      if (event.kind !== "closed") continue;
      const evidence = event.evidence?.trim();
      const at = Date.parse(event.at);
      if (!evidence || !Number.isFinite(at)) continue;
      dated.push({ title: event.title, site: names.get(project.asset) ?? project.name, line: `${actorIdentity(event.by).name} · ${evidenceLine(evidence)}`, task: event.taskId, project: project.asset, at });
    }
  }

  dated.sort((a, b) => b.at - a.at);
  // One overdue check leads the lines, so it is never the line that is cut;
  // the count says how many more there are.
  const first = mostOverdue(late);
  const lead: AgentsWeekLine[] = first ? [{ title: "Outcome check", site: first.card.displayName, project: first.card.id,
    line: openCheckText(first.timing).replace(/^./, (letter) => letter.toUpperCase()), late: true }] : [];
  const latest = [...lead, ...dated.map(({ at: _at, ...line }) => line), ...pending].slice(0, lines);
  return { building, shipped, proven, watching, checks: countOpenChecks(timings), latest };
}
