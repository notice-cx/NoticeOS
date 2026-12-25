// Does every collected search report have its review task? The runner's filer
// (scripts/runner/panel-review.mjs) turns each complete weekly collection into
// one Ntasks task. When it stops, nothing else says so: the site's review mark
// becomes overdue from a task's due date, and there is no task. This check
// compares the two records that already exist, the archive and the newest task
// snapshot, once a night. It asks no provider and no task service.

import { javascriptInstant } from '@noticeos/postgres';
import { getConfigDocuments } from './config-store.js';
import { eligibleAssets } from './hygiene.js';
import { observeCondition, type Observation, priorCount } from './ongoing-condition.js';
import { readSerpPanelLandings, type SerpPanelLanding } from './serp-panel-landings.js';
import { asRecord } from './shared.js';

export const SEARCH_REVIEW_RULE_ID = 'search-review-missing';

/**
 * How long a collection may wait for its review. The filer waits for the daily
 * refresh to publish the collection, so a collection that lands after a day's
 * refresh is filed about a day later.
 */
export const SEARCH_REVIEW_GRACE_MS = 36 * 3_600_000;

const SCHEDULES = 'config/constants.json';
const REFRESH_ROSTER = 'config/signal-panels.json';
/** The filer's id in scripts/scheduled-jobs.mts. */
const FILER_JOB = 'panel-review';

/** What the newest snapshot says about one site's reviews. `newestDay` is null
 * when the poller looked and the site has none; `unknown` is every way of not
 * having looked. */
type SnapshotReviews = { state: 'unknown' } | { state: 'no-project' } | { state: 'read'; newestDay: string | null };

interface Snapshot {
  capturedAt: string;
  reviews(asset: string): SnapshotReviews;
}

function reviewsOf(project: Record<string, unknown> | undefined): SnapshotReviews {
  if (project === undefined) return { state: 'no-project' };
  if (project.ok === false || project.panelReview === undefined) return { state: 'unknown' };
  if (project.panelReview === null) return { state: 'read', newestDay: null };
  // The review shown can be an older one still open, so only the newest day
  // over all of them answers. An older poller sends none.
  const newest = asRecord(project.panelReview)?.newestPanelDate;
  return typeof newest === 'string' ? { state: 'read', newestDay: newest } : { state: 'unknown' };
}

async function readSnapshot(env: Pick<IngestEnv, 'STORE'>): Promise<Snapshot | null> {
  const [row] = await env.STORE.read((tx) =>
    tx.query<{ capturedAt: string; payload: string }>(
      `SELECT captured_at AS "capturedAt", payload::text AS payload
         FROM noticeos.task_snapshots
        ORDER BY captured_at DESC, snapshot_id DESC LIMIT 1`,
    ),
  );
  const payload = row ? asRecord(JSON.parse(row.payload)) : null;
  // `unavailable`: the hosted reader lost Ntasks and cleared its projects.
  if (!row || !Array.isArray(payload?.projects) || asRecord(payload.ntasks)?.mapping === 'unavailable') return null;
  const projects = new Map(payload.projects.map(asRecord).flatMap((project) =>
    typeof project?.asset === 'string' ? [[project.asset, project] as const] : []));
  return { capturedAt: javascriptInstant(row.capturedAt), reviews: (asset) => reviewsOf(projects.get(asset)) };
}

/** The sites whose operator turned off what a review needs: the filer itself,
 * or the daily refresh that publishes what the review reads. */
async function readTurnedOff(env: IngestEnv): Promise<(asset: string) => boolean> {
  const [settings, roster] = await getConfigDocuments(env, [SCHEDULES, REFRESH_ROSTER]);
  const filer = asRecord(asRecord(asRecord(settings?.body)?.schedules)?.[FILER_JOB]);
  if (filer?.enabled === false) return () => true;
  const refreshed = asRecord(asRecord(roster?.body)?.assets);
  return (asset) => asRecord(refreshed?.[asset])?.enabled === false;
}

/** The figures an alert shows beside its sentence. */
interface MissingReview {
  /** The UTC day the report was collected. */
  reportDate: string;
  landedAt: string;
  /** The newest report the site has a review for; null when it has none. */
  newestReviewDate: string | null;
  tasksReadAt: string;
}

/** What tonight's records say about one site. */
function observe(
  asset: string, landing: SerpPanelLanding | undefined, off: boolean, snapshot: Snapshot | null,
): { state: 'clear' | 'unknown' } | { state: 'missing'; inputs: MissingReview } {
  if (!landing || off) return { state: 'clear' };
  if (snapshot === null) return { state: 'unknown' };
  const reviews = snapshot.reviews(asset);
  // The filer files only where the site has a task project.
  if (reviews.state === 'no-project') return { state: 'clear' };
  if (reviews.state === 'unknown') return { state: 'unknown' };
  if (reviews.newestDay !== null && reviews.newestDay >= landing.panelDate) return { state: 'clear' };
  // Only a snapshot taken after the wait can say that the review never came.
  // A newer collection still inside its wait leaves an open alert as it is.
  if (Date.parse(snapshot.capturedAt) - Date.parse(landing.landedAt) < SEARCH_REVIEW_GRACE_MS) return { state: 'unknown' };
  return {
    state: 'missing',
    inputs: {
      reportDate: landing.panelDate, landedAt: landing.landedAt,
      newestReviewDate: reviews.newestDay, tasksReadAt: snapshot.capturedAt,
    },
  };
}

export interface SearchReviewOptions {
  /** The sites to check; every active site when absent. */
  assets?: readonly string[];
  /** False where no filer runs for the workspace, so no review is owed. */
  filing?: boolean;
  nowMs?: number;
}

export interface SearchReviewResult {
  assets: number;
  fired: number;
  refreshed: number;
  resolved: number;
  failed: { asset: string; error: string }[];
}

/** One night's check: raises, refreshes or closes at most one alert a site. */
export async function runSearchReviewCheck(env: IngestEnv, opts: SearchReviewOptions = {}): Promise<SearchReviewResult> {
  const nowMs = opts.nowMs ?? Date.now();
  const at = new Date(nowMs).toISOString();
  const assets = opts.assets ?? (await eligibleAssets(env)).map((site) => site.asset);
  const filing = opts.filing !== false;
  const landings = new Map(
    filing ? (await readSerpPanelLandings(env, nowMs)).landings.map((landing) => [landing.asset, landing]) : [],
  );
  const [turnedOff, snapshot] = await Promise.all([readTurnedOff(env), readSnapshot(env)]);
  const result: SearchReviewResult = { assets: assets.length, fired: 0, refreshed: 0, resolved: 0, failed: [] };
  for (const asset of assets) {
    const observation = observe(asset, landings.get(asset), turnedOff(asset), snapshot);
    try {
      const change = await observeCondition(env, { asset, ruleId: SEARCH_REVIEW_RULE_ID, runInstant: 'lastObservedAt' }, at, (prior): Observation =>
        observation.state === 'missing'
          ? {
              state: 'firing',
              severity: 'warn',
              metric: 'search-review',
              message: `The ${observation.inputs.reportDate} search report has no review task`,
              inputs: {
                rule: SEARCH_REVIEW_RULE_ID,
                occurrences: priorCount(prior, 'occurrences') + 1,
                lastObservedAt: at,
                evaluatedAt: at,
                ...observation.inputs,
              },
            }
          : observation);
      result.fired += change.fired;
      result.refreshed += change.refreshed;
      result.resolved += change.resolved;
    } catch (error) {
      result.failed.push({ asset, error: error instanceof Error ? error.message.slice(0, 500) : String(error) });
    }
  }
  return result;
}
