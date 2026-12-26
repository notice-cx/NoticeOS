import { describe, expect, it } from 'vitest';
import { deployReferences } from '../src/deploy-references.js';
import { releaseAnnotationNote } from '../src/release-annotations.js';

const COMMIT = 'a1b2c3d4e5f60718293a4b5c6d7e8f9001122334';
const read = (ref: string | null, note: string | null = null, kind = 'deploy') => deployReferences({ kind, ref, note });

describe('what a recorded deploy names', () => {
  it('reads a task in the ref, whatever the note says', () => {
    expect(read('md-1w2')).toMatchObject({ task: 'md-1w2', commit: null });
    expect(read(' md-1w2.3 ', 'Refs: md-9')).toMatchObject({ task: 'md-1w2.3', commit: null });
  });

  it('reads the task from a Refs line when the ref is the commit', () => {
    expect(read(COMMIT, 'Titles\nRefs: md-1w2.3')).toMatchObject({ task: 'md-1w2.3', commit: COMMIT });
    expect(read(COMMIT.slice(0, 7), 'Refs: md-1w2, md-1w2.')).toMatchObject({ task: 'md-1w2', commit: COMMIT.slice(0, 7) });
    expect(read(null, 'Refs: md-1w2 after the July batch')).toMatchObject({ task: 'md-1w2', commit: null });
  });

  it('names no task when the note names several, or none', () => {
    expect(read(COMMIT, 'Refs: md-1w2, md-4kq').task).toBeNull();
    expect(read(COMMIT, 'Refs: md-1w2\nRefs: md-4kq').task).toBeNull();
    expect(read(COMMIT, 'Follows md-1w2').task).toBeNull();
    expect(read(null).task).toBeNull();
  });

  it('lists every task the deploy names, which is when each of them began', () => {
    expect(read(COMMIT, 'Refs: md-1w2, md-4kq').tasks).toEqual(['md-1w2', 'md-4kq']);
    expect(read('md-9', 'Refs: md-1w2').tasks).toEqual(['md-1w2', 'md-9']);
    expect(deployReferences({ kind: 'deploy', ref: 'release-42', note: 'Refs: md-1w2' }, 'md').tasks).toEqual(['md-1w2']);
    expect(read(COMMIT, 'Follows md-1w2').tasks).toEqual([]);
  });

  it('reads the Refs line over a release name, and never over a task of the asset itself', () => {
    expect(read('release-42', 'Titles\nRefs: md-1w2.3')).toMatchObject({ task: 'md-1w2.3', commit: null });
    const named = (ref: string, note: string) => deployReferences({ kind: 'deploy', ref, note }, 'md').task;
    expect(named('release-42', 'Refs: md-1w2.3')).toBe('md-1w2.3');
    expect(named('md-1w2', 'Refs: nw-9')).toBe('md-1w2');
    expect(named('md-1w2', 'Refs: md-9')).toBe('md-1w2');
  });

  it('reads the commit of an imported release, and no task from its branch name', () => {
    const note = releaseAnnotationNote({ source: 'releases.jsonl', sequence: 0, id: 'c'.repeat(64), commit: COMMIT,
      recordedAt: '2026-10-01T13:00:00Z', branch: 'Refs: md-1w2 x', supersedes: [] });
    expect(read(COMMIT, note)).toEqual({ task: null, tasks: [], commit: COMMIT });
  });

  it('reads nothing from a change that is not a deploy', () => {
    expect(read('md-1w2', null, 'config')).toEqual({ task: null, tasks: [], commit: null });
  });
});
