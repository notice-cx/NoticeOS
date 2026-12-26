import { describe, expect, it } from 'vitest';
import { CodebaseHistoryImport } from '../src/codebase-history.js';
import { comparableCodebaseTools } from '../src/codebase-instrument.js';
import { effectiveReleaseAnnotations, releaseAnnotationNote, releaseDetail, releaseFromNote } from '../src/release-annotations.js';

const tools = { image: `example.com/measure@sha256:${'a'.repeat(64)}`, profile: 'b'.repeat(64), scc: '3', jscpd: '5', lizard: '1' };
const report = { asset: 'example.com', generatedAt: '2026-11-02T12:00:00Z', history: { effectiveAt: '2026-10-01T23:59:59Z', selectionRef: 'main' }, repository: { commit: 'a'.repeat(40), ref: 'main', committedAt: '2026-09-30T12:00:00Z' }, tools, measures: { code_lines: 50 } };
const release = (commit: string, sequence: number, extra = {}) => ({ source: 'releases.jsonl', sequence, id: String(sequence).repeat(64), commit, recordedAt: `2026-10-01T1${sequence}:00:00Z`, supersedes: [], ...extra });

describe('history import contract', () => {
  it('keeps effective, commit and measured timestamps distinct; requires pinned comparable instruments', () => {
    const bundle = { version: 1, asset: 'example.com', reports: [report], releases: [] };
    expect(CodebaseHistoryImport.safeParse(bundle).success).toBe(true);
    expect(CodebaseHistoryImport.safeParse({ ...bundle, reports: [{ ...report, asset: 'other.example' }] }).success).toBe(false);
    expect(CodebaseHistoryImport.safeParse({ ...bundle, reports: [{ ...report, history: undefined }] }).success).toBe(false);
    expect(CodebaseHistoryImport.safeParse({ ...bundle, reports: [{ ...report, tools: { ...tools, image: 'example.com/measure:main' } }] }).success).toBe(false);
    expect(CodebaseHistoryImport.safeParse({ ...bundle, reports: [{ ...report, history: { ...report.history, effectiveAt: '2027-01-01T00:00:00Z' } }] }).success).toBe(false);
    expect(comparableCodebaseTools(tools, { ...tools })).toBe(true);
    expect(comparableCodebaseTools(tools, { ...tools, profile: undefined })).toBe(false);
    expect(comparableCodebaseTools(tools, { ...tools, image: 'another' })).toBe(false);
  });

  it('collapses superseded attempts, same-commit retries, and existing deploy annotations without losing ordinary events', () => {
    const a = release('a'.repeat(40), 1);
    const b = release('b'.repeat(40), 2, { supersedes: [a.commit] });
    const retry = release(b.commit, 3);
    const items = [a, b, retry].map(row => ({ at: row.recordedAt, kind: 'external', ref: row.commit, note: releaseAnnotationNote(row) }));
    expect(releaseFromNote(items[0]!.note)).toEqual(a);
    expect(effectiveReleaseAnnotations(items)).toEqual([items[2]]);
    const deploy = { at: '2026-10-01T15:00:00Z', kind: 'deploy', ref: b.commit, note: 'Confirmed deploy' };
    expect(effectiveReleaseAnnotations([...items, deploy])).toEqual([deploy]);
    expect(releaseFromNote('ordinary note')).toBeNull();
    expect(releaseDetail(b)).toMatch(/ · Replaces aaaaaaaaaaaa$/);
    expect(releaseDetail(a)).not.toContain('Replaces');
  });

  it.each([['with', true], ['without', false]])('keeps an imported release %s a deployment time on its date when its commit goes live again after another one', (_, confirmed) => {
    const imported = (commit: string, sequence: number, at: string) => ({ at, kind: confirmed ? 'deploy' : 'external', ref: commit,
      note: releaseAnnotationNote(release(commit, sequence, confirmed ? { deployedAt: at } : { recordedAt: at })) });
    const recorded = (ref: string | null, at: string) => ({ at, kind: 'deploy', ref, note: 'Recorded with the key of example.com' });
    const [x, y] = ['a'.repeat(40), 'b'.repeat(40)];
    const first = imported(x, 1, '2026-10-01T12:00:00Z');
    const second = imported(y, 2, '2026-10-08T12:00:00Z');
    const back = recorded(x, '2026-10-20T12:00:00Z');
    // A deploy logged by hand names a task or nothing, never its commit.
    for (const between of [second, recorded(y, second.at), recorded('md-1w2', second.at), recorded(null, second.at)]) {
      expect(effectiveReleaseAnnotations([back, between, first])).toEqual([back, between, first]);
    }
    // The same release recorded both ways is one deploy, whichever clock is ahead.
    for (const at of ['2026-10-01T11:59:00Z', '2026-10-01T12:05:00Z']) {
      expect(effectiveReleaseAnnotations([second, recorded(x, at), first])).toEqual([second, recorded(x, at)]);
    }
  });
});
