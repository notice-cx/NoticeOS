import { ArrowDown, ArrowRight, Check, CircleHelp, CircleX, Folder } from 'lucide-react';
import type { ReactNode } from 'react';
import type { WorkflowRun, WorkflowsPayload } from '@shared/workflows';
import { formatNextRun, utcRunReference } from '@shared/scheduled-jobs';
import { OFFSITE_LEFTOVERS_GUIDE, type BackupLocation, type BackupPart, type BackupStatus, type OffsiteLeftovers } from '../../../../../packages/contract/src/backup-evidence.mjs';
import { StatusBanner } from '@/components/surface/StatusBanner';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { formatCalendarDate } from '@/lib/format';
import { cn } from '@/lib/utils';

interface PartFace { name: string; unit: string; folder: string | null }
const PART: Record<BackupPart, PartFace> = {
  postgres: { name: 'Operational database', unit: 'databases', folder: 'noticeos-database.dump' },
  r2: { name: 'Reports and stored files', unit: 'files', folder: 'report-files/' },
  taskHub: { name: 'Tasks', unit: 'exports', folder: 'ntasks-tasks.json' },
  assets: { name: 'Product databases', unit: 'databases', folder: 'asset-databases/' },
  history: { name: 'Historical reports', unit: 'sets', folder: 'history/' },
  recovery: { name: 'Recovery keys and settings', unit: 'files', folder: 'recovery/' },
};
/** A set taken before tasks moved to Ntasks copied each task database into `beads/`. */
const OLDER_TASK_SET: PartFace = { name: 'Task databases', unit: 'databases', folder: 'beads/' };
/** What a part holds in this run's set. The task part follows the run's own
 * targets: the Ntasks export, an older set's task databases, or, with no
 * target recorded, no folder and a count in plain items. */
function partFace(part: { id: BackupPart; targets: readonly string[] }): PartFace {
  if (part.id !== 'taskHub' || part.targets.includes('ntasks')) return PART[part.id];
  return part.targets.length > 0 ? OLDER_TASK_SET : { ...PART.taskHub, unit: 'items', folder: null };
}
const STATUS: Record<BackupStatus, string> = { completed: 'Copied', failed: 'Failed', blocked: 'Not copied', not_configured: 'Not selected', unrecorded: 'Not recorded' };
function Status({ status, label }: { status: BackupStatus; label?: string }) {
  const Icon = status === 'completed' ? Check : status === 'failed' ? CircleX : CircleHelp;
  return <span className={cn('inline-flex items-center gap-1.5 text-sm font-medium', status === 'completed' ? 'text-healthy' : status === 'failed' || status === 'blocked' ? 'text-error' : 'text-muted-foreground')}>
    <Icon className="size-4 shrink-0" aria-hidden />{label ?? STATUS[status]}
  </span>;
}
/** `place` stands in for the path the server left out. */
function Destination({ name, location, place }: { name: string; location: BackupLocation; place: string | null }) {
  const missing = location.status === 'not_configured' ? 'No destination configured' : 'Folder path was not recorded for this run';
  return <div className="min-w-0 space-y-2">
    <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="flex items-center gap-2 text-sm font-semibold"><Folder className="size-4" aria-hidden />{name}</h3><Status status={location.status} /></div>
    {place === null || location.status === 'not_configured'
      ? <p className="break-words font-mono text-xs [overflow-wrap:anywhere]">{location.path ?? missing}</p>
      : location.status === 'completed' ? <p className="text-xs text-muted-foreground">{place}</p> : null}
    {location.path && <p className="text-xs text-muted-foreground">{location.context === 'host' ? 'Folder on the host machine' : location.context === 'backup-worker' ? 'Path inside the backup worker; the host path was not recorded' : 'Recorded path; host mapping was not recorded'}</p>}
  </div>;
}
/** The next step is the administrator's when the reader has no access to the server. */
function Leftovers({ folders, unreadable, oldest, administrator }: OffsiteLeftovers & { administrator: boolean }) {
  const one = folders === 1, it = one ? 'it' : 'them', stay = `${folders.toLocaleString()} ${one ? 'folder stays' : 'folders stay'}`;
  return <StatusBanner severity="warn" subject="backup:leftovers" lead={administrator
    ? `${stay} in this server’s sync folder until its administrator deletes ${it}` : `${stay} in the sync folder until you delete ${it}`}>
    {oldest ? <>Oldest known date: <time dateTime={oldest}>{formatCalendarDate(oldest)}</time>. </> : null}
    {unreadable > 0 ? `This backup could not read ${one ? 'it' : `${unreadable.toLocaleString()} of them`}. ` : null}
    {administrator ? 'Send the administrator this guide: ' : null}
    <a className="font-medium text-foreground underline underline-offset-4" href={OFFSITE_LEFTOVERS_GUIDE}>How to check and delete {it}</a>
  </StatusBanner>;
}
export function BackupExecutionDetails({ children }: { children: ReactNode }) {
  return <details className="border-t border-border pt-4"><summary className="cursor-pointer text-sm font-medium">Execution details</summary><div className="mt-4">{children}</div></details>;
}
export function BackupRunDetails({ run, captured, pending }: { run: WorkflowRun | null; captured: WorkflowsPayload['backup']; pending: boolean }) {
  const recorded = run && captured?.runId === run.id ? captured : null;
  if (!recorded) return <section aria-label="Backup contents" className="space-y-3 py-2">
    <h2 className="text-lg font-semibold">{pending ? 'Loading backup contents' : run?.state === 'running' ? 'Backup in progress' : !run ? 'No backup run available' : 'Backup contents unavailable'}</h2>
    {!pending && run?.state !== 'running' ? <p className="text-sm text-muted-foreground">{!run ? 'Select a recorded run to inspect its contents and destinations.' : 'This run has no matching contents or destination record. Its success status alone does not establish which products or offsite copies it contains.'}</p> : null}
  </section>;
  const { evidence, pathsHidden = false } = recorded;
  const sites = evidence.parts.find(part => part.id === 'assets')!;
  return <section aria-label="Backup contents" className="space-y-5">
    <div className="flex flex-wrap items-end justify-between gap-3 border-b border-border pb-4">
      <div><h2 className="text-2xl font-semibold">{evidence.complete ? 'Local backup complete' : 'Backup incomplete'}</h2>
        {sites.status === 'not_configured' ? <p className="mt-1 text-sm text-muted-foreground">No product databases were selected for this run.</p> : null}</div>
      <time dateTime={evidence.finishedAt} title={utcRunReference(evidence.finishedAt)} className="text-sm text-muted-foreground tabular-nums">{formatNextRun(evidence.finishedAt)}</time>
    </div>
    <div className="grid min-w-0 items-stretch gap-3 md:grid-cols-[1fr_auto_1fr]">
      <Destination name="Local backup set" location={evidence.local} place={pathsHidden ? 'On this server' : null} />
      <span className="flex items-center justify-center px-2"><ArrowRight className="hidden size-5 text-muted-foreground md:block" aria-hidden /><ArrowDown className="size-4 text-muted-foreground md:hidden" aria-hidden /></span>
      <Destination name="Sync-folder copy" location={evidence.offsite} place={pathsHidden ? 'In this server’s sync folder' : null} />
    </div>
    {evidence.offsiteLeftovers ? <Leftovers {...evidence.offsiteLeftovers} administrator={pathsHidden} /> : null}
    <Table stacked aria-label="Captured backup contents"><TableHeader><TableRow><TableHead>Contents</TableHead><TableHead>Captured</TableHead><TableHead>Local set</TableHead><TableHead>Sync folder</TableHead></TableRow></TableHeader>
      <TableBody>{evidence.parts.map(part => { const face = partFace(part); return <TableRow key={part.id}>
        <TableCell label="Contents"><span className="font-medium">{face.name}</span>{pathsHidden || face.folder === null ? null : <code className="mt-1 block text-xs text-muted-foreground">{face.folder}</code>}
          {part.targets.length > 0 && <p className="mt-1 break-words text-xs text-muted-foreground">{part.status === 'completed' ? 'Included' : 'Selected'}: {part.targets.join(', ')}{part.totalTargets > part.targets.length ? ` · ${part.totalTargets - part.targets.length} more` : ''}</p>}
        </TableCell>
        <TableCell label="Captured" className="tabular-nums">{part.status === 'not_configured' ? 'None selected' : part.status === 'unrecorded' ? 'Unknown' : <>{part.copied.toLocaleString()} / {part.expected?.toLocaleString() ?? '?'} <span className="text-xs text-muted-foreground">{face.unit}</span></>}</TableCell>
        <TableCell label="Local set"><Status status={part.status === 'completed' ? evidence.local.status : part.status} /></TableCell>
        <TableCell label="Sync folder">{part.id === 'recovery' && part.status !== 'unrecorded' ? <span className="text-sm text-muted-foreground">Excluded</span> : <Status status={part.status === 'completed' ? evidence.offsite.status : part.status} />}</TableCell>
      </TableRow>; })}</TableBody>
    </Table>
    <div className="flex flex-wrap gap-x-8 gap-y-2 border-y border-border py-3 text-sm text-muted-foreground"><span className="inline-flex items-center gap-2"><CircleHelp className="size-4" aria-hidden />Cloud upload: unverified</span><span className="inline-flex items-center gap-2"><CircleHelp className="size-4" aria-hidden />Restore test: unverified</span></div>
    <p className="text-xs text-muted-foreground">Recovery keys are excluded from sync-folder copies.{pathsHidden ? null : ' Keep their recovery folder in your password manager.'}</p>
  </section>;
}
