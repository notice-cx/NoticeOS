import { readTempoMppSettings, TOWER_CONFIG_FILES } from '@noticeos/contract/configuration';
import { REPORT_STALE_MULTIPLIER } from '@noticeos/contract/reporting';
import { tempoMppScope } from '@noticeos/contract/tempo-mpp';
import type { WorkspaceStore } from '@noticeos/postgres';
import { configDocumentKey } from '../../../scripts/config-documents.mjs';
import { SCHEDULED_JOBS, cronIntervalMinutes, scheduleFor, type ScheduleOverrides } from '../../../scripts/scheduled-jobs.mjs';
import type { SourceScan } from '../shared/revenue-coverage';

const JOB = SCHEDULED_JOBS.find((job) => job.id === 'tempo-mpp')!;

/** Tempo keeps its last scan beside its payments, not with the connection
 * checks. The scan reads every product it is mapped to at once; the answer is
 * null for any other product, and for all of them once collection is off. */
export async function loadTempoScan(store: WorkspaceStore, now: Date): Promise<(asset: string) => SourceScan | null> {
  const [saved] = await store.read((tx) => tx.query<{ settings: string | null; schedules: string | null; scans: string | null }>(
    `SELECT (SELECT body->'tempoMpp' FROM noticeos.config_documents WHERE document_key = $1)::text AS settings,
            (SELECT body->'schedules' FROM noticeos.config_documents WHERE document_key = $2)::text AS schedules,
            (SELECT json_agg(json_build_object('scope', scope, 'failed', failed, 'attempted', last_attempt_at, 'completed', completed_at))
               FROM noticeos.tempo_mpp_scans)::text AS scans`,
    [configDocumentKey(TOWER_CONFIG_FILES.integrations), configDocumentKey(TOWER_CONFIG_FILES.constants)]));
  const settings = saved?.settings ? readTempoMppSettings(JSON.parse(saved.settings)) : null;
  const schedule = scheduleFor(JOB, (saved?.schedules ? JSON.parse(saved.schedules) : null) as ScheduleOverrides | null ?? {});
  if (!settings?.enabled || !schedule.enabled) return () => null;
  const scans = (saved?.scans ? JSON.parse(saved.scans) : []) as { scope: string; failed: boolean; attempted: string; completed: string | null }[];
  const scan = scans.find(({ scope }) => scope === tempoMppScope(settings));
  if (!scan) return () => null;
  const late = (cronIntervalMinutes(schedule.cron) ?? 60) * REPORT_STALE_MULTIPLIER * 60_000;
  const answer: SourceScan = {
    state: scan.failed ? 'failing' : now.getTime() - Date.parse(scan.attempted) > late ? 'overdue' : 'working',
    completedAt: scan.completed && new Date(scan.completed).toISOString(),
  };
  const mapped = new Set(settings.mappings.map(({ asset }) => asset));
  return (asset) => mapped.has(asset) ? answer : null;
}
