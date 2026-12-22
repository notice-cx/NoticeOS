// The Wall's live feed contract: what `GET /api/wall/feed` returns, shared by
// the Worker that unions the store's events and the column that draws them.
// Every line is a stored event; an empty window says so and never invents one.

/** The closed vocabulary, one entry per kind of line. */
export const WALL_FEED_KINDS = [
  "task-done",
  "task-closed",
  "task-claimed",
  "task-filed",
  "task-chosen",
  "alert",
  "resolved",
  "source-failed",
  "source-waiting",
  "source-back",
  "job-failed",
  "collected",
  "revenue",
  "cost",
  "insights",
  "report",
  "deployed",
  "change",
  "setting-saved",
] as const;

export type WallFeedKind = (typeof WALL_FEED_KINDS)[number];

/** Token names only (doc 14): recorded success is `healthy`, a failure
 * `error`, an alert its own severity, money its series identity, the rest
 * neutral ink. The glyph carries the kind, so colour is never alone. */
export type WallFeedTone = "healthy" | "error" | "warn" | "info" | "revenue" | "cost" | "neutral";

/** The kind's word, shown in capitals above the line. A close where nothing
 * shipped (`task-closed`) shows its resolution's word instead (Won't do,
 * Duplicate, Can't reproduce, Already handled). */
export const WALL_FEED_LABEL: Readonly<Record<WallFeedKind, string>> = {
  "task-done": "Task done",
  "task-closed": "Closed",
  "task-claimed": "Claimed",
  "task-filed": "New task",
  "task-chosen": "Chosen",
  alert: "Alert",
  resolved: "Resolved",
  "source-failed": "Source failed",
  "source-waiting": "Waiting",
  "source-back": "Source back",
  "job-failed": "Job failed",
  collected: "Collected",
  revenue: "Revenue",
  cost: "Cost",
  insights: "Insights",
  report: "Nightly report",
  deployed: "Deployed",
  change: "Change",
  "setting-saved": "Setting saved",
};

export interface WallFeedItem {
  /** `<source>:<row id>`, stable across polls, so the column animates only a
   * line it has not drawn before. A folded line carries its newest member's. */
  id: string;
  /** ISO instant of the newest event the line stands for. */
  at: string;
  kind: WallFeedKind;
  /** The kind's word; an annotation's own kind word for a `change`. */
  label: string;
  /** The asset the line is about, or null for a portfolio-wide line. */
  asset: string | null;
  /** That asset's display name — named whenever there is one. A failure of
   * several sites names them here and has no single asset. */
  site: string | null;
  /** A bounded sentence; individual task entries retain more of their title. */
  text: string;
  /** How many stored events the line folds; 1 for a single event. */
  count: number;
  tone: WallFeedTone;
  /** A failure that is over: the same source or job has succeeded since. */
  recovered?: true;
  /** A task line's worker, when the snapshot named who filed, claimed or
   * closed it, or the person who picked one of its choices: the line reads
   * "claude closed …", with the model beside an agent's name. */
  who?: string;
  model?: string | null;
  /** A close's evidence as the closer gave it: its commit and links become chips. */
  evidence?: string | null;
  /** A pick's option as a sentence names it: the line reads "Dana chose (b) Keep both on …". */
  choice?: string;
  /** A task line's task id: the line opens that task's page. */
  task?: string;
}

export interface WallFeedPayload {
  generatedAt: string;
  /** The window's start: 6 PM yesterday in the OS time zone. */
  since: string;
  /** Newest first, at most `limit` lines. */
  items: WallFeedItem[];
  limit: number;
}

/** Lines fetched per poll. */
export const WALL_FEED_LIMIT = 50;
/** Same-kind events closer than this fold into one line. */
export const WALL_FEED_FOLD_MS = 15 * 60_000;
/** The column's poll. */
export const WALL_FEED_POLL_MS = 30_000;
/** A line older than this drops to muted ink. */
export const WALL_FEED_AGED_MS = 12 * 3_600_000;
/** How long a new line keeps its arrival tint. */
export const WALL_FEED_TINT_MS = 2 * 60_000;
/** At most one arrival this often; a burst queues. */
export const WALL_FEED_ARRIVAL_GAP_MS = 2_000;
/** The slide-in. */
export const WALL_FEED_SLIDE_MS = 240;
/** A line's word budget (the UX gate's label budget). */
export const WALL_FEED_MAX_WORDS = 12;
export const WALL_FEED_TASK_MAX_WORDS = 32;
/** The local hour the window opens at, the evening before. */
export const WALL_FEED_WINDOW_HOUR = 18;
/** The rows the TV's feed column draws (its 952 px body at about 70 px a row),
 * and so the most the one-column Wall on a tablet or phone lists. */
export const WALL_FEED_TV_ROWS = 12;

/** Words in a line, as the budget counts them. */
export function feedWordCount(text: string): number {
  return text.trim() === "" ? 0 : text.trim().split(/\s+/).length;
}

/** `text` cut to the word budget, marked with an ellipsis when cut. */
export function feedSentence(text: string, max = WALL_FEED_MAX_WORDS): string {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length <= max) return words.join(" ");
  return `${words.slice(0, max).join(" ").replace(/[,.;:—–-]+$/, "")}…`;
}

/** Offset of `timeZone` from UTC at `atMs`, in milliseconds. */
function zoneOffsetMs(timeZone: string, atMs: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(atMs));
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const local = Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"), part("second"));
  return local - Math.floor(atMs / 1000) * 1000;
}

/**
 * The feed's window start: 6 PM on the day before `now`'s calendar date in
 * `timeZone` (the saved `os_time_zone`), as an ISO instant. A zone name the
 * runtime cannot resolve falls back to UTC rather than to no window.
 */
export function feedWindowStart(now: Date, timeZone: string): string {
  let zone = timeZone;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone }).format(now);
  } catch {
    zone = "UTC";
  }
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  const [y, m, d] = today.split("-").map(Number) as [number, number, number];
  const wall = Date.UTC(y, m - 1, d - 1, WALL_FEED_WINDOW_HOUR, 0, 0);
  const first = wall - zoneOffsetMs(zone, wall);
  // Across a DST change the offset at the guess and at the answer differ;
  // the second reading is the one in force at 6 PM.
  const second = wall - zoneOffsetMs(zone, first);
  return new Date(second).toISOString();
}
