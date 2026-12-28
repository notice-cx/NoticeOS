/** Bounded backup metadata shared by the worker, execution history and Tower. */
import { D1_FAILURE_LABELS, d1FailureLabel, d1ProviderFailure, type D1Failure, type D1ProviderFailure } from './cloudflare-d1.mts';

export const BACKUP_PARTS = ['postgres', 'r2', 'taskHub', 'assets', 'history', 'recovery'] as const;
export type BackupPart = typeof BACKUP_PARTS[number];
const BACKUP_STAGES = ['preparation', ...BACKUP_PARTS, 'instructions', 'publication', 'offsite', 'retention', 'cleanup'] as const;
export interface BackupFailure {
  stage: typeof BACKUP_STAGES[number];
  cause: string;
  /** Cloudflare's answer to a refused asset-database export. */
  provider?: D1ProviderFailure;
}
export type BackupStatus = 'completed' | 'failed' | 'blocked' | 'not_configured' | 'unrecorded';
export interface BackupLocation {
  path: string | null;
  context: 'host' | 'backup-worker' | 'recorded';
  status: BackupStatus;
}
/** Folders in the offsite folder that no cleanup of this installation removes. */
export interface OffsiteLeftovers {
  folders: number;
  /** How many of them the backup could not read. */
  unreadable: number;
  /** The oldest `YYYY-MM-DD` in their names or restore instructions. */
  oldest: string | null;
}
export interface BackupRunEvidence {
  version: 1;
  startedAt: string;
  finishedAt: string;
  complete: boolean;
  local: BackupLocation;
  offsite: BackupLocation;
  parts: { id: BackupPart; status: BackupStatus; copied: number; expected: number | null; targets: string[]; totalTargets: number }[];
  /** Only when there are any. */
  offsiteLeftovers?: OffsiteLeftovers;
}
/** The same results and counts for a reader who cannot open the server's folders. */
export function withoutBackupPaths(evidence: BackupRunEvidence): BackupRunEvidence {
  return { ...evidence, local: { ...evidence.local, path: null }, offsite: { ...evidence.offsite, path: null } };
}
type Row = Record<string, unknown>;
const row = (value: unknown): Row | null => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Row : null;
const only = (value: Row, keys: readonly string[]) => Object.keys(value).every(key => keys.includes(key));
const status = (value: unknown): value is BackupStatus => ['completed', 'failed', 'blocked', 'not_configured', 'unrecorded'].includes(value as string);
const count = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= 1e12;
const date = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value));
const target = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/.test(value);
const TASK_FAILURES = {
  tasks_changed: 'Ntasks changed during every export attempt',
  tasks_refused: 'Ntasks refused backup access',
  tasks_check_unavailable: 'Ntasks could not verify backup access',
  tasks_unavailable: 'Ntasks export unavailable',
};
const failurePrefix = 'backup-failure:';
export function isBackupFailure(value: unknown): value is BackupFailure {
  const failure = row(value);
  if (!failure || !only(failure, ['stage', 'cause', 'provider']) || !BACKUP_STAGES.includes(failure.stage as BackupFailure['stage'])
    || typeof failure.cause !== 'string' || failure.cause.length > 48) return false;
  if (failure.provider !== undefined) {
    const provider = row(failure.provider), read = d1ProviderFailure(provider);
    if (!provider || !read || !only(provider, ['status', 'code']) || Object.keys(provider).length !== Object.keys(read).length
      || failure.stage !== 'assets' || !failure.cause.startsWith('d1_')) return false;
  }
  return failure.cause === 'stage_failed'
    || failure.stage === 'taskHub' && Object.hasOwn(TASK_FAILURES, failure.cause)
    || failure.stage === 'preparation' && ['worker_unavailable', 'worker_busy', 'worker_timeout'].includes(failure.cause)
    || failure.stage === 'assets' && (
    failure.cause === 'd1_unreachable' || /^d1_http_[45]\d{2}$/u.test(failure.cause)
    || failure.cause.startsWith('d1_') && Object.hasOwn(D1_FAILURE_LABELS, failure.cause.slice(3))
  );
}

/** Store a bounded reason in the existing scheduled job detail field. */
export function backupFailureDetail(failure: unknown): string | null {
  if (!isBackupFailure(failure)) return null;
  const { provider } = failure;
  return `${failurePrefix}${failure.stage}:${failure.cause}${provider ? `:${provider.status ?? ''}:${provider.code ?? ''}` : ''}`;
}

/** The runner puts its own note before the reason on a catch-up or a retry
 * ("startup catch-up for … · backup-failure:…"), so the reason is the last part. */
export function readBackupFailureDetail(detail: unknown): BackupFailure | null {
  const reason = typeof detail === 'string' ? detail.split(' · ').at(-1)! : '';
  if (reason.length > 80 || !reason.startsWith(failurePrefix)) return null;
  const [stage, cause, ...numbers] = reason.slice(failurePrefix.length).split(':');
  if (numbers.length !== 0 && numbers.length !== 2) return null;
  if (numbers.some(value => value !== '' && !/^\d{1,10}$/u.test(value))) return null;
  const [status, code] = numbers.map(value => value === '' ? undefined : Number(value));
  const failure = numbers.length === 0 ? { stage, cause }
    : { stage, cause, provider: { ...(status === undefined ? {} : { status }), ...(code === undefined ? {} : { code }) } };
  return isBackupFailure(failure) ? failure : null;
}

/** The first failed part in a run's own evidence, for a run that names no cause. */
export function backupFailureFromEvidence(value: unknown): BackupFailure | null {
  if (!isBackupRunEvidence(value)) return null;
  const stage = value.parts.find(part => part.status === 'failed')?.id
    ?? (value.local.status === 'failed' ? 'publication' : value.offsite.status === 'failed' ? 'offsite' : null);
  return stage ? { stage, cause: 'stage_failed' } : null;
}

/** Only an explicitly complete operation can become a successful job record.
 * A backup worker older than this app names no cause; the run's own evidence
 * still names the part that failed. */
export function backupRunOutcome(value: unknown): { outcome: 'ran' | 'failed'; detail: string | null } {
  const result = row(value);
  if (result?.ok === true) return { outcome: 'ran', detail: null };
  const named = { stage: result?.stage, cause: result?.cause };
  const reason = (result?.provider ? backupFailureDetail({ ...named, provider: result.provider }) : null)
    ?? backupFailureDetail(named) ?? backupFailureDetail(backupFailureFromEvidence(result?.backup));
  // Only a closed set of outcomes can leave the private worker report.
  const backup = row(result?.backup);
  const saved = row(backup?.local)?.status === 'completed'
    ? backup?.complete ? 'full-local' : row(backup?.offsite)?.status === 'completed' ? 'partial-both' : 'partial-local'
    : null;
  return { outcome: 'failed', detail: saved && reason ? `backup-copy:${saved} · ${reason}` : reason };
}

const FAILED_STAGES: Record<BackupFailure['stage'], string> = {
  preparation: 'Backup preparation', postgres: 'Operational database', r2: 'Stored files', taskHub: 'Tasks',
  assets: 'Product databases', history: 'Analytical history', recovery: 'Recovery credentials',
  instructions: 'Restore instructions', publication: 'Save to this installation', offsite: 'Offsite copy',
  retention: 'Cleanup of old backups', cleanup: 'Backup cleanup',
};
/** The recorded reason as the Tower's pages show it. */
export function backupFailureLabel({ stage, cause, provider }: BackupFailure): string {
  if (stage === 'taskHub' && Object.hasOwn(TASK_FAILURES, cause)) return TASK_FAILURES[cause as keyof typeof TASK_FAILURES];
  if (cause === 'stage_failed') return `${FAILED_STAGES[stage]} failed`;
  if (cause === 'worker_unavailable') return 'Backup worker unavailable';
  if (cause === 'worker_busy') return 'A previous backup is still in progress';
  if (cause === 'worker_timeout') return 'Backup worker did not finish in time';
  if (cause.startsWith('d1_http_')) return `Cloudflare check returned HTTP ${cause.slice(8)}`;
  if (cause === 'd1_unreachable') return 'Cloudflare backup check could not reach Notice';
  return `Cloudflare database backup · ${d1FailureLabel(cause.slice(3) as D1Failure, provider)}`;
}
export function backupFolder(value: unknown): string | null {
  return typeof value === 'string' && value.length <= 2048 && /^(?:\/|[A-Za-z]:[\\/])/.test(value)
    && !/[\u0000-\u001f\u007f?#]/.test(value) ? value : null;
}
function location(value: unknown): value is BackupLocation {
  const r = row(value);
  return Boolean(r && only(r, ['path', 'context', 'status']) && (r.path === null || backupFolder(r.path))
    && ['host', 'backup-worker', 'recorded'].includes(r.context as string) && status(r.status));
}
function leftovers(value: unknown): value is OffsiteLeftovers {
  const r = row(value);
  return Boolean(r && only(r, ['folders', 'unreadable', 'oldest']) && count(r.folders) && r.folders > 0
    && count(r.unreadable) && r.unreadable <= r.folders
    && (r.oldest === null || typeof r.oldest === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(r.oldest)));
}

export const OFFSITE_LEFTOVERS_GUIDE = 'https://docs.notice.cx/operate/backups-and-restore#folders-that-no-cleanup-removes';
/** The line a command prints under a backup's result. */
export function offsiteLeftoversLine({ folders, unreadable, oldest }: OffsiteLeftovers): string {
  const one = folders === 1;
  return [`${folders} ${one ? 'folder stays' : 'folders stay'} in the offsite folder until you delete ${one ? 'it' : 'them'}.`,
    ...(oldest ? [`Oldest known date: ${oldest}.`] : []),
    ...(unreadable ? [`This run could not read ${one ? 'it' : `${unreadable} of them`}.`] : []),
    `How to check and delete: ${OFFSITE_LEFTOVERS_GUIDE}`].join(' ');
}
export function isBackupRunEvidence(value: unknown): value is BackupRunEvidence {
  const r = row(value);
  if (!r || !only(r, ['version', 'startedAt', 'finishedAt', 'complete', 'local', 'offsite', 'parts', 'offsiteLeftovers']) || r.version !== 1
    || !date(r.startedAt) || !date(r.finishedAt) || r.finishedAt < r.startedAt || typeof r.complete !== 'boolean'
    || !location(r.local) || !location(r.offsite) || r.offsiteLeftovers !== undefined && !leftovers(r.offsiteLeftovers) || !Array.isArray(r.parts) || r.parts.length !== BACKUP_PARTS.length) return false;
  return r.parts.every((value, index) => {
    const p = row(value);
    return p && only(p, ['id', 'status', 'copied', 'expected', 'targets', 'totalTargets']) && p.id === BACKUP_PARTS[index]
      && status(p.status) && count(p.copied) && (p.expected === null || count(p.expected) && p.copied <= p.expected)
      && (p.status !== 'completed' || p.expected === null || p.copied === p.expected)
      && (!r.complete || p.status === 'completed' || p.status === 'not_configured' || p.id === 'recovery' && p.status === 'unrecorded')
      && Array.isArray(p.targets) && p.targets.length <= 32 && p.targets.every(target) && count(p.totalTargets) && p.totalTargets >= p.targets.length;
  }) && (!r.complete || r.local.status === 'completed');
}

/** Project only known fields; error text, SQL and credential custody stay private. */
export function backupEvidenceFromReport(value: unknown): BackupRunEvidence | null {
  const r = row(value), stages = row(r?.stages), set = row(r?.backupSet);
  if (!r || !stages || !set || !date(r.startedAt) || !date(r.finishedAt)) return null;
  const paths = row(r.locations);
  const context = r.context === 'backup-worker' ? 'backup-worker' : r.context === 'host' ? 'host' : 'recorded';
  const localStatus = row(stages.publication)?.status;
  const offsiteStatus = row(stages.offsite)?.status;
  if (!status(localStatus) || !status(offsiteStatus)) return null;
  const parts = BACKUP_PARTS.map(id => {
    const p = row(stages[id]);
    const names = Array.isArray(p?.targets) ? p.targets.filter(target) : [];
    return { id, status: status(p?.status) ? p.status : 'unrecorded' as const,
      copied: count(p?.copied) ? p.copied : 0, expected: count(p?.expected) ? p.expected : null,
      targets: names.slice(0, 32), totalTargets: names.length };
  });
  // The folders' names stay in the private report.
  const left = row(r.offsiteLeftovers);
  const offsiteLeftovers = left && { folders: left.folders, unreadable: left.unreadable, oldest: left.oldest };
  const evidence: BackupRunEvidence = { version: 1, startedAt: r.startedAt, finishedAt: r.finishedAt,
    complete: set.complete === true,
    local: { path: backupFolder(row(paths?.local)?.path) ?? backupFolder(set.path),
      context: row(paths?.local)?.context === 'host' ? 'host' : context, status: localStatus },
    offsite: { path: backupFolder(row(paths?.offsite)?.path),
      context: row(paths?.offsite)?.context === 'host' ? 'host' : context, status: offsiteStatus }, parts,
    ...(leftovers(offsiteLeftovers) ? { offsiteLeftovers } : {}) };
  return isBackupRunEvidence(evidence) ? evidence : null;
}
