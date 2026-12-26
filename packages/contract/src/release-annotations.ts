import type { ReleaseRecord } from './codebase-history.js';
import { RELEASE_NOTE_PREFIX } from './deploy-references.js';

export const releaseAnnotationNote = (release: ReleaseRecord): string => RELEASE_NOTE_PREFIX + JSON.stringify(release);

/** Imported records use a reserved note prefix in the append-only annotation
 * store. Ordinary operator notes retain their original text. */
export function releaseFromNote(note: string | null): ReleaseRecord | null {
  if (!note?.startsWith(RELEASE_NOTE_PREFIX)) return null;
  try {
    const value: unknown = JSON.parse(note.slice(RELEASE_NOTE_PREFIX.length));
    if (!value || typeof value !== 'object') return null;
    const record = value as ReleaseRecord;
    return typeof record.source === 'string' && Number.isSafeInteger(record.sequence) && record.sequence >= 0 && /^[a-f0-9]{64}$/u.test(record.id)
      && /^[a-f0-9]{40}$/u.test(record.commit) && Number.isFinite(Date.parse(record.recordedAt))
      && (record.deployedAt === undefined || (typeof record.deployedAt === 'string' && Number.isFinite(Date.parse(record.deployedAt))))
      && (record.branch === undefined || typeof record.branch === 'string')
      && (record.counts === undefined || (record.counts !== null && ['added', 'changed', 'removed', 'total'].every(key => {
        const count = record.counts![key as keyof NonNullable<ReleaseRecord['counts']>];
        return Number.isSafeInteger(count) && count >= 0;
      })))
      && Array.isArray(record.supersedes) && record.supersedes.length <= 100
      && record.supersedes.every(commit => typeof commit === 'string' && /^[a-f0-9]{40}$/u.test(commit)) ? record : null;
  } catch { return null; }
}

export function releaseDetail(release: ReleaseRecord): string {
  const counts = release.counts;
  return [release.deployedAt ? `Deployment confirmed ${release.deployedAt}` : `Release recorded ${release.recordedAt}; deployment time unconfirmed`,
    `Commit ${release.commit}`, release.branch ? `Branch ${release.branch}` : null,
    counts ? `Pages: ${counts.added} added, ${counts.changed} changed, ${counts.removed} removed (${counts.total} total)` : null,
    `Source ${release.source}`, release.deployedAt ? `Release recorded ${release.recordedAt}` : null,
    release.supersedes.length > 0 ? `Replaces ${release.supersedes.map(commit => commit.slice(0, 12)).join(', ')}` : null].filter(Boolean).join(' · ');
}

interface TimelineRow { at: string; kind: string; ref: string | null; note: string | null }

/** The imported releases that a deploy recorded on its own stands for: the same
 * commit with no other release or deploy in between. A deploy logged by hand
 * names a task or nothing, so it counts as another one. Going back to an older
 * commit is a deploy of its own, so the imported one keeps its place and date.
 * `unlisted` deploys come in between too, and stand for nothing. */
function recordedImports<T extends TimelineRow>(recorded: readonly T[], unlisted: readonly TimelineRow[],
  imported: readonly { item: T; release: ReleaseRecord }[]): Set<TimelineRow> {
  const live = [...[...recorded, ...unlisted].map((item, index) => ({ item, own: index < recorded.length,
    commit: item.ref && /^[a-f0-9]{40}$/u.test(item.ref) ? item.ref : `unnamed ${index}` })),
    ...imported.map(({ item, release }) => ({ item, own: false, commit: release.commit }))]
    .sort((a, b) => Date.parse(a.item.at) - Date.parse(b.item.at) || a.commit.localeCompare(b.commit));
  const found = new Set<TimelineRow>();
  for (let from = 0, to = 0; from < live.length; from = to) {
    while (to < live.length && live[to]!.commit === live[from]!.commit) to++;
    const turn = live.slice(from, to);
    if (turn.some(({ own }) => own)) for (const { item, own } of turn) if (!own) found.add(item);
  }
  return found;
}

/** The rows to show. `unlisted` are the stored deploys a list that is cut short
 * leaves out: without them an old import looks next to a return to its commit. */
export function effectiveReleaseAnnotations<T extends TimelineRow>(items: readonly T[], unlisted: readonly TimelineRow[] = []): T[] {
  const releases = items.flatMap(item => {
    const release = releaseFromNote(item.note);
    return release ? [{ item, release }] : [];
  });
  const releaseItems = new Set(releases.map(row => row.item));
  const recorded = items.filter(item => !releaseItems.has(item) && item.kind === 'deploy');
  const recordedAlready = recordedImports(recorded, unlisted, releases);
  const superseded = new Map<string, number>();
  for (const { release } of releases) for (const commit of release.supersedes) {
    const key = JSON.stringify([release.source, commit]);
    superseded.set(key, Math.max(release.sequence, superseded.get(key) ?? -1));
  }
  const preferred = new Map<string, (typeof releases)[number]>();
  for (const row of releases) {
    const { release } = row;
    if ((superseded.get(JSON.stringify([release.source, release.commit])) ?? -1) > release.sequence
      || recordedAlready.has(row.item)) continue;
    const previous = preferred.get(release.commit)?.release;
    if (!previous || Number(Boolean(release.deployedAt)) > Number(Boolean(previous.deployedAt))
      || (Boolean(release.deployedAt) === Boolean(previous.deployedAt) && (release.recordedAt > previous.recordedAt
        || (release.recordedAt === previous.recordedAt && release.id > previous.id)))) preferred.set(release.commit, row);
  }
  const kept = new Set([...preferred.values()].map(row => row.item));
  return items.filter(item => !releaseItems.has(item) || kept.has(item));
}
