// The version a packaged app runs, and since when this installation runs it.
// Authored TypeScript: pnpm generate emits the runtime and declarations.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { RunningVersion } from '../apps/tower/shared/running-version.js';
import type { SourceVersion } from '../apps/tower/shared/source-version.js';
import { sourceVersion } from './source-version.mjs';

const RECORD = '.local/running-version.json';

/** Uncommitted changes leave the commit as it was, so the mark for them counts too. */
function recordedSince(file: string, version: SourceVersion, now: number): string | null {
  try {
    const saved: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!saved || typeof saved !== 'object' || !('commit' in saved) || saved.commit !== version.commit
      || !('modified' in saved) || saved.modified !== version.modified
      || !('since' in saved) || typeof saved.since !== 'string') return null;
    const since = Date.parse(saved.since);
    return Number.isFinite(since) && since <= now ? new Date(since).toISOString() : null;
  } catch { return null; }
}

/** Call once when the app starts. The first start of a version is recorded in
 * the installation's home, so a restart keeps the time. A time that cannot be
 * saved is left out, because the next start could not repeat it. */
export function runningVersion(root: string, home: string, now: number = Date.now()): RunningVersion | null {
  const version = sourceVersion(root);
  if (version === null) return null;
  const file = path.join(home, RECORD);
  const recorded = recordedSince(file, version, now);
  if (recorded !== null) return { ...version, since: recorded };
  const since = new Date(now).toISOString();
  const temporary = `${file}.${randomUUID()}`;
  try {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(temporary, JSON.stringify({ commit: version.commit, modified: version.modified, since }) + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(temporary, file);
    return { ...version, since };
  } catch {
    try { rmSync(temporary, { force: true }); } catch { /* Its folder is not there either. */ }
    return { ...version, since: null };
  }
}
