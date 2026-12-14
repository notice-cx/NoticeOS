import type { AssetDetailPayload } from '@shared/asset-detail';
import type { WallPayload } from '@shared/wall';
import { workWeeks, type WorkProject } from '@shared/work';
import { SAMPLE_BOARD_DAYS } from './task-sample';
import {
  cardWorkOf, snapshotInbox, snapshotNeedsYou, wallAgentsOf, wallAttentionTasksOf, wallNextUpOf,
  type TaskReading,
} from '@shared/board-readings';

// The sample board is complete, including every project’s waiting list. Reuse
// the same projections as the worker so an answer updates every open surface.
export function withBoard(path: string, report: unknown, projects: WorkProject[], capturedAt: string) {
  const snapshot: TaskReading = {
    capturedAt,
    projects: projects.map(project => {
      const decisions = new Set(project.waiting.map(task => task.id));
      const rows = [...project.waiting, ...project.ready, ...project.inProgress, ...(project.blocked ?? [])];
      return {
        ...project,
        waitingUrgent: project.waiting.filter(item => item.issueType === 'gate' || item.priority <= 1).length,
        attentionTasks: { complete: true, items: rows.map(item => ({ ...item, decision: decisions.has(item.id) })) },
      };
    }),
  };
  if (path !== '/api/wall') {
    const product = report as AssetDetailPayload;
    return { ...product, operator: snapshotInbox(snapshot, product.asset.id) };
  }
  const wall = report as WallPayload;
  const now = new Date(capturedAt);
  const since = new Date(now.getTime() - SAMPLE_BOARD_DAYS * 86_400_000).toISOString().slice(0, 10);
  const weeks = new Map(projects.map(project => {
    const items = project.recentlyClosed.flatMap(({ closedAt, resolution }) => closedAt ? [{
      at: closedAt, ...(resolution && resolution !== 'done' ? { resolution } : {}),
    }] : []);
    return [project.asset, workWeeks(project.history, { since, observedAt: capturedAt, items }, now, wall.osTimeZone ?? 'UTC')];
  }));
  const work = cardWorkOf(snapshot, weeks);
  return {
    ...wall,
    assets: wall.assets.map(asset => ({ ...asset, work: work.get(asset.id) ?? null })),
    operator: snapshotNeedsYou(snapshot),
    workProjects: projects.map(({ asset }) => work.get(asset) ?? null),
    agents: wallAgentsOf(snapshot),
    next: wallNextUpOf(snapshot, now),
    attentionTasks: wallAttentionTasksOf(snapshot),
  } satisfies WallPayload;
}
