// GET /api/work — the read-only task board. The Tower never talks to the hub;
// it reads the newest task snapshot ingest filed (`./task-snapshot`), the daily
// rollup (`./task-daily`) and the site names, and writes nothing.

import { assetDisplayName } from "@noticeos/contract/asset-name";
import type { WorkspaceStore } from "@noticeos/postgres";
import { readSites, type SiteRecord } from "./asset-registry";
import { loadTaskDailyHistory } from "./task-daily";
import { loadLatestTaskSnapshot, scopeTaskSnapshot, type TaskSnapshot } from "./task-snapshot";
import {
  WORK_OWNER,
  WORK_POLL_CADENCE_HOURS,
  emptyWorkHistory,
  workWeeks,
  type WorkPayload,
  type WorkCloses,
  type WorkProject,
  type WorkWeeks,
} from "../shared/work";

export interface WorkPayloadOptions {
  now: Date;
  /** The snapshot the caller already read (the task source seam reads it once
   * per request, `./task-source`); absent reads the newest one here. */
  snapshot?: TaskSnapshot | null;
  /** The registry already read by the task source for this request. */
  sites?: readonly SiteRecord[];
  /** Configured asset/prefix identities, including projects not yet sampled. */
  projects?: readonly { asset: string; prefix: string }[];
  /** The installation's clock (`os_time_zone`), which decides where a week
   * starts. UTC when the caller has none. */
  timeZone?: string;
}

/** The days of history a state's week needs: today and the seven before it.
 * Done is counted from the snapshot's closes instead. */
const WEEKS_HISTORY_DAYS = 8;

/** The closes a project's snapshot entry carries, by asset id: a project the
 * poller could not read has none. */
function closesByAsset(snapshot: TaskSnapshot | null): Map<string, WorkCloses> {
  return new Map((snapshot?.projects ?? []).flatMap((project) => (project.ok && project.closes ? [[project.asset, { ...project.closes, observedAt: snapshot!.capturedAt }] as const] : [])));
}

/** Each project's week against the week before, keyed by asset id: done from
 * the snapshot's closes, the states from the daily rollup's last few days.
 * What the Wall's work tile reads. A project with neither is absent. */
export async function loadWorkWeeks(store: WorkspaceStore, snapshot: TaskSnapshot | null, now: Date, timeZone: string): Promise<Map<string, WorkWeeks>> {
  const since = new Date(now.getTime() - WEEKS_HISTORY_DAYS * 86_400_000).toISOString().slice(0, 10);
  const history = await loadTaskDailyHistory(store, { since });
  const closes = closesByAsset(snapshot);
  const assets = new Set([...history.byProject.keys(), ...closes.keys()]);
  return new Map([...assets].map((asset) => [asset, workWeeks(history.byProject.get(asset) ?? emptyWorkHistory(), closes.get(asset), now, timeZone)]));
}

/** The whole board. */
export async function buildWorkPayload(
  store: WorkspaceStore,
  { now, snapshot: given, sites: givenSites, projects: configured, timeZone = "UTC" }: WorkPayloadOptions,
): Promise<WorkPayload> {
  const generatedAt = now.toISOString();

  const stored = given === undefined ? await loadLatestTaskSnapshot(store) : given;
  const sites = givenSites ?? await readSites(store);
  const { snapshot, archivedProjects, refused } = scopeTaskSnapshot(stored, sites, configured);
  const history = await loadTaskDailyHistory(store);

  if (!snapshot) {
    // No snapshot has ever been filed: a fully-formed payload with no projects,
    // so the client branches on loading/error only.
    return {
      generatedAt,
      capturedAt: null,
      pollCadenceHours: WORK_POLL_CADENCE_HOURS,
      owner: WORK_OWNER,
      projects: [],
      archivedProjects,
      historyDays: history.days,
    };
  }

  const names = new Map(sites.map((site) => [site.id, assetDisplayName(site.isOs, site.displayName)]));

  const projects: WorkProject[] = snapshot.projects.map(
    // Card, finding and Wall fields stay off the /work payload: the board
    // already lists the tasks they summarize.
    ({
      panelReview: _cardOnly,
      handoffs: _findingOnly,
      waitingUrgent: _wallOnly,
      attentionTasks: _wallAttentionOnly,
      // The board reads the weeks counted from them, not the closes.
      closes,
      ...project
    }): WorkProject => {
      // No rollup rows yet: an empty history, never a dropped project.
      const series = history.byProject.get(project.asset) ?? emptyWorkHistory();
      return {
        ...project,
        // An unknown asset id still renders under its own id, so config drift shows.
        name: names.get(project.asset) ?? project.asset,
        history: series,
        // A store with no rollup and a snapshot with no closes have no weeks
        // to read, which is not a week of zeroes.
        ...(history.days > 0 || closes ? { weeks: workWeeks(series, closes ? { ...closes, observedAt: snapshot.capturedAt } : undefined, now, timeZone) } : {}),
      };
    },
  );

  return {
    generatedAt,
    capturedAt: snapshot.capturedAt,
    pollCadenceHours: WORK_POLL_CADENCE_HOURS,
    owner: WORK_OWNER,
    projects,
    ...(refused.length > 0 ? { refusedProjects: refused.map(({ asset }) => names.get(asset) ?? asset) } : {}),
    archivedProjects,
    historyDays: history.days,
  };
}
