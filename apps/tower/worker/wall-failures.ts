// What failed, for the Wall's live feed: collection failures and failed job
// runs, each stated once and marked when it is over.
//
// - A source is one capability of one site (and one report of an archive).
//   Its failures since its last success are one failure that is still open;
//   those before that success are one that is over. Only the same source's own
//   success ends it.
// - Sources of one capability that failed together, for the same reason, are
//   one line that names their sites.
// - A failed job run is a line of its own unless the source failures recorded
//   during it account for every failure the run reported. A run that reported
//   no count (it was refused, threw or was cut off) always keeps its line.

import { ALL_SCHEDULED_JOBS, jobRunName } from "../../../scripts/scheduled-jobs.mjs";
import { WALL_FEED_FOLD_MS } from "../shared/wall-feed";
import type { JobSubject } from "./job-subjects";

const FAILURE_WORDS: Readonly<Record<string, string>> = {
  access: "access denied",
  "rate-limit": "rate limited",
  budget: "out of budget",
  network: "network error",
  provider: "provider error",
  "invalid-report": "unreadable report",
  "incomplete-report": "incomplete report",
  configuration: "setup problem",
  monitoring: "could not save",
};

/** One source: its key, and what a line says about it. */
export interface Source {
  capability: string;
  label: string;
  asset: string | null;
  /** The archive report, or the live target: what sets two sources of one
   * site and capability apart. */
  part: string;
  /** An archive counts its reports instead of naming one reason. */
  archive: boolean;
}

export interface SourceFailure {
  id: string;
  source: Source;
  atMs: number;
  /** The recorded failure kind; one this build has no words for reads "failed". */
  reason: string | null;
  /** The run that met it did not count it: a report kept though cut short. */
  unreported?: boolean;
}

/** A stretch in which every attempt of a source failed, for a source that
 * keeps no row per attempt. Each end is either an attempt that failed, whose
 * own run is part of the stretch, or a success, whose run is not. */
export interface FailingSpan {
  source: Source;
  fromMs: number;
  fromFailure: boolean;
  toMs: number;
  toSuccess: boolean;
}

export interface SourceSuccess {
  source: Source;
  atMs: number;
}

export interface FailureLine {
  id: string;
  atMs: number;
  /** The sites it is about; null is the account itself. */
  assets: (string | null)[];
  text: string;
  count: number;
  recovered: boolean;
}

export const sourceKey = (source: Source): string => JSON.stringify([source.capability, source.asset, source.part]);

const reports = (n: number) => `${n} ${n === 1 ? "report" : "reports"}`;

/** Rows newest first, chained into runs: a row joins the run above it when it
 * finished within the fold gap of that run's previous row. */
export function runsOf<T extends { atMs: number }>(rows: readonly T[]): T[][] {
  const sorted = [...rows].sort((a, b) => b.atMs - a.atMs);
  const runs: T[][] = [];
  for (const row of sorted) {
    const current = runs.at(-1);
    const last = current?.at(-1);
    if (current && last && last.atMs - row.atMs <= WALL_FEED_FOLD_MS) current.push(row);
    else runs.push([row]);
  }
  return runs;
}

function groupBy<T>(rows: readonly T[], key: (row: T) => string): T[][] {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const held = groups.get(key(row));
    if (held) held.push(row);
    else groups.set(key(row), [row]);
  }
  return [...groups.values()];
}

/** Each source's newest success. */
export function lastSuccesses(successes: readonly SourceSuccess[]): Map<string, number> {
  const last = new Map<string, number>();
  for (const { source, atMs } of successes) {
    const key = sourceKey(source);
    last.set(key, Math.max(last.get(key) ?? -Infinity, atMs));
  }
  return last;
}

export function sourceFailureLines(failures: readonly SourceFailure[], successes: readonly SourceSuccess[]): FailureLine[] {
  const last = lastSuccesses(successes);
  const ended = (failure: SourceFailure) => (last.get(sourceKey(failure.source)) ?? -Infinity) > failure.atMs;
  // One entry per source, open or over: its newest failure's time and reason,
  // its oldest's id, so a repeat is the same line and not a new arrival.
  const entries = groupBy(failures, (failure) => `${ended(failure)}\0${sourceKey(failure.source)}`).map((list) => {
    const sorted = [...list].sort((a, b) => b.atMs - a.atMs);
    const newest = sorted[0]!;
    return { id: sorted.at(-1)!.id, atMs: newest.atMs, source: newest.source, count: list.length, recovered: ended(newest),
      words: FAILURE_WORDS[newest.reason ?? ""] ?? null };
  });
  const alike = groupBy(entries, ({ source, recovered, words }) =>
    JSON.stringify([source.capability, recovered, source.archive ? null : words]));
  return alike.flatMap((list) => runsOf(list).map((run) => {
    const { source, recovered, words } = run[0]!;
    const shared = run.every((entry) => entry.words === words) ? words : null;
    const what = source.archive
      ? `${source.label}: ${reports(run.length)} failed${shared && !recovered ? ` (${shared})` : ""}`
      : words ? `${source.label}: ${words}` : `${source.label} failed`;
    return {
      id: run.at(-1)!.id,
      atMs: run[0]!.atMs,
      assets: [...new Set(run.map((entry) => entry.source.asset))],
      text: recovered ? `${what}, now working` : what,
      count: run.reduce((sum, entry) => sum + entry.count, 0),
      recovered,
    };
  }));
}

// ─── jobs ───────────────────────────────────────────────────────────────────

/** The capabilities each collection job reads. A job that is not here reads no
 * recorded source, so its failed runs always keep their own line. */
const JOB_CAPABILITIES: Readonly<Record<string, readonly string[]>> = {
  counters: ["ga4-daily", "gsc-daily"],
  "signal-dumps": ["ga4-archive", "gsc-archive", "bing-archive"],
  pull: ["bing-daily"],
  mediavine: ["mediavine-revenue"],
  stripe: ["stripe-revenue", "stripe-subscriptions"],
  adsense: ["adsense-revenue"],
  mercury: ["mercury-banking"],
  posthog: ["posthog-archive"],
  clarity: ["clarity-export"],
  crux: ["crux-daily"],
  dataforseo: ["dataforseo-research"],
  "dataforseo-recovery": ["dataforseo-research"],
  "ga4-realtime": ["ga4-realtime"],
};
const ARCHIVE_CAPABILITY: Readonly<Record<string, string>> = { ga4: "ga4-archive", gsc: "gsc-archive", "bing-webmaster": "bing-archive" };

export interface FailedRun {
  id: string;
  job: string;
  startedMs: number;
  atMs: number;
  detail: string | null;
  /** A customer server's run: the failures its step reported, in words. */
  summary: string | null;
  /** A customer server's subject hash; "" when the run covers the workspace. */
  subject: string;
}

export interface JobSuccess {
  job: string;
  subject: string;
  /** Pressed by a person on a standalone installation: may cover one site only. */
  manual: boolean;
  startedMs: number;
}

/** How many collections a run said failed; null when it did not say. */
export function reportedFailures(run: Pick<FailedRun, "detail" | "summary">): number | null {
  const text = run.detail?.startsWith("hosted:") ? (run.detail.startsWith("hosted:exhausted") ? run.summary : null) : run.detail;
  if (!text) return null;
  const counted = /(?:^|[\s,])(\d+)(?: [A-Za-z]+){0,2} failed\b/.exec(text);
  if (counted) return Number(counted[1]);
  return /\bcollection failed\b/.test(text) ? 1 : null;
}

/** The runner's clock and the collector's may disagree by this much. */
const CLOCK_SLACK_MS = 5_000;

const jobOf = (name: string) => ALL_SCHEDULED_JOBS.find((entry) => jobRunName(entry) === name || entry.id === name);

/** Do the sources known to have failed during this run account for all of the
 * failures it reported? */
function explained(run: FailedRun, id: string | undefined, subject: JobSubject | undefined, failures: readonly SourceFailure[], spans: readonly FailingSpan[]): boolean {
  const capabilities = id ? JOB_CAPABILITIES[id] : undefined;
  const reported = reportedFailures(run);
  if (!capabilities || !reported) return false;
  // A subject this build cannot name could be any site: no claim about it.
  if (run.subject && !subject) return false;
  const covers = (source: Source) => capabilities.includes(source.capability)
    && (!subject || source.asset === subject.asset)
    && (!subject?.archive || (source.capability === ARCHIVE_CAPABILITY[subject.archive.provider]
      && (subject.archive.report === undefined || source.part === subject.archive.report)));
  const found = new Set<string>();
  // Stripe reports sites; each has two sources.
  const unit = (source: Source) => (id === "stripe" ? String(source.asset) : sourceKey(source));
  for (const { id: attempt, source, atMs, unreported } of failures) {
    if (!unreported && covers(source) && atMs >= run.startedMs - CLOCK_SLACK_MS && atMs <= run.atMs + CLOCK_SLACK_MS) {
      // One archive run can fail several days of the same report.
      found.add(source.archive ? attempt : unit(source));
    }
  }
  for (const { source, fromMs, fromFailure, toMs, toSuccess } of spans) {
    const begun = fromFailure ? run.atMs >= fromMs - CLOCK_SLACK_MS : run.startedMs > fromMs;
    const lasting = toSuccess ? run.atMs < toMs : run.startedMs <= toMs + CLOCK_SLACK_MS;
    if (covers(source) && begun && lasting) found.add(unit(source));
  }
  return found.size >= reported;
}

export function jobFailureLines(runs: readonly FailedRun[], successes: readonly JobSuccess[],
  failures: readonly SourceFailure[], spans: readonly FailingSpan[], subjects: ReadonlyMap<string, JobSubject>): FailureLine[] {
  const ended = (run: FailedRun) => {
    const id = jobOf(run.job)?.id;
    return successes.some((success) => success.job === run.job && success.subject === run.subject && success.startedMs > run.startedMs
      && !(success.manual && id && JOB_CAPABILITIES[id]));
  };
  const own = runs
    .map((run) => ({ ...run, recovered: ended(run), about: subjects.get(run.subject) }))
    .filter((run) => !explained(run, jobOf(run.job)?.id, run.about, failures, spans));
  // A site's own repeats are one entry; the same job failing for several
  // sites or reports together is one line.
  const entries = groupBy(own, (run) => JSON.stringify([run.job, run.recovered, run.about?.asset ?? run.subject])).map((list) => {
    const sorted = [...list].sort((a, b) => b.atMs - a.atMs);
    return { id: sorted.at(-1)!.id, atMs: sorted[0]!.atMs, job: sorted[0]!.job, recovered: sorted[0]!.recovered,
      asset: sorted[0]!.about?.asset ?? null, count: list.length };
  });
  return groupBy(entries, (entry) => JSON.stringify([entry.job, entry.recovered])).flatMap((list) => runsOf(list).map((run) => {
    const { job, recovered } = run[0]!;
    const count = run.reduce((sum, entry) => sum + entry.count, 0);
    const failed = `${jobOf(job)?.label ?? job} failed${count > 1 ? ` ${count} times` : ""}`;
    return {
      id: `job:${run.at(-1)!.id}`,
      atMs: run[0]!.atMs,
      assets: [...new Set(run.map((entry) => entry.asset))],
      text: recovered ? `${failed}, then ran again` : failed,
      count,
      recovered,
    };
  }));
}
