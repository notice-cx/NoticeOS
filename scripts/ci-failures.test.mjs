import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { caseName, checkName, COPY_STEP, failedCases, groupFailures, publication, report, together } from './ci-failures.mjs';

const at = (minute) => `2026-12-20T10:${String(minute).padStart(2, '0')}:00Z`;
const run = (id, conclusion, jobs = [], event = 'push') => ({
  id, conclusion, event, at: at(id), sha: `${id}`.repeat(40).slice(0, 40), url: `https://example.com/runs/${id}`,
  jobs: jobs.map((job, index) => ({ conclusion: 'failure', url: `https://example.com/runs/${id}/jobs/${index}`, cases: [], ...job })),
});
const VERDICT = { name: 'build', step: 'verdict' };
const WALL = 'e2e/wall.spec.ts › the Wall fits the TV';
const COPY = 'copies a backup';

test('a replay reports a first failure, a new one, a recovery and a return once each, and a repeat not at all', () => {
  const runs = [
    run(1, 'success'),
    run(2, 'failure', [{ name: 'browser (1)', cases: [WALL] }, { name: 'scripts (2)', conclusion: 'success' }, VERDICT]),
    // The repeat moved to another runner.
    run(3, 'failure', [{ name: 'browser (3)', cases: [WALL] }, { name: 'scripts (2)', conclusion: 'success' }, VERDICT]),
    run(4, 'failure', [{ name: 'browser (1)', cases: [WALL] }, { name: 'scripts (2)', cases: [COPY] }, VERDICT]),
    run(5, 'success'),
    run(6, 'failure', [{ name: 'scripts (1)', cases: [COPY] }, VERDICT], 'merge_group'),
  ];
  const { groups, changes } = groupFailures(runs);
  const wall = `browser: ${WALL}`;
  const copy = `scripts: ${COPY}`;
  assert.deepEqual(changes, [
    { kind: 'new', key: wall, run: 2 },
    { kind: 'new', key: copy, run: 4 },
    { kind: 'fixed', key: wall, run: 5 },
    { kind: 'fixed', key: copy, run: 5 },
    { kind: 'back', key: copy, run: 6 },
  ]);
  const [first, second] = groups;
  assert.deepEqual(first.runs, [2, 3, 4]);
  assert.equal(first.first.url, 'https://example.com/runs/2/jobs/0');
  assert.equal(first.latest.url, 'https://example.com/runs/4/jobs/0');
  assert.equal(first.lastPassed.url, 'https://example.com/runs/1');
  assert.equal(first.fixed.url, 'https://example.com/runs/5');
  assert.equal(second.times, 2);
  assert.equal(second.fixed, null);
  assert.equal(second.first.url, 'https://example.com/runs/4/jobs/1');
  assert.equal(second.since.url, 'https://example.com/runs/6/jobs/0');
  assert.equal(second.lastPassed.url, 'https://example.com/runs/5');
});

test('a push that ran no checks, because its commit passed in the merge queue, fixes nothing', () => {
  const failed = [{ name: 'browser (1)', cases: [WALL] }];
  const passed = run(1, 'success', [], 'merge_group');
  const push = { ...run(3, 'success'), sha: passed.sha };
  const { groups: [wall], changes } = groupFailures([passed, run(2, 'failure', failed, 'merge_group'), push, run(4, 'failure', failed, 'merge_group')]);
  assert.deepEqual(changes, [{ kind: 'new', key: `browser: ${WALL}`, run: 2 }]);
  assert.deepEqual([wall.runs, wall.fixed, wall.lastPassed.url], [[2, 4], null, passed.url]);
  // A push whose commit the queue never passed ran every check itself.
  assert.equal(groupFailures([run(2, 'failure', failed, 'merge_group'), run(3, 'success')]).groups[0].fixed.url, 'https://example.com/runs/3');
});

test('a case last passed in the newest run that ran its check, even when that run failed elsewhere', () => {
  const { groups } = groupFailures([
    run(1, 'success'),
    run(2, 'failure', [{ name: 'browser (1)', cases: [WALL] }, { name: 'scripts (1)', conclusion: 'success' }]),
    run(3, 'failure', [{ name: 'browser (1)', cases: [WALL] }, { name: 'scripts (1)', cases: [COPY] }]),
  ]);
  assert.equal(groups.find((group) => group.check === 'scripts').lastPassed.url, 'https://example.com/runs/2');
});

test('a check that was cancelled, skipped or died before its tests neither fixes nor repeats a case', () => {
  for (const job of [{ name: 'browser (1)', conclusion: 'cancelled' }, { name: 'browser (1)', conclusion: 'skipped' }, { name: 'browser (1)', step: 'pnpm install' }]) {
    const { groups } = groupFailures([
      run(1, 'failure', [{ name: 'browser (1)', cases: [WALL] }]),
      run(2, 'failure', [job, { name: 'scripts (1)', cases: [COPY] }]),
    ]);
    const wall = groups.find((group) => group.name === WALL);
    assert.deepEqual([wall.fixed, wall.runs], [null, [1]], job.conclusion ?? job.step);
  }
});

test('the verdict job is a failure of its own only when no other job failed', () => {
  assert.deepEqual(groupFailures([run(1, 'failure', [{ name: 'scripts (1)', cases: [COPY] }, VERDICT])]).groups.map((group) => group.check), ['scripts']);
  assert.deepEqual(groupFailures([run(1, 'failure', [VERDICT])]).groups.map((group) => group.name), ['step "verdict" failed without naming a test']);
});

test('an image skipped after a CI failure is told apart from an image that failed, until one is published', () => {
  const ci = [run(1, 'success'), run(2, 'failure', [{ name: 'browser (1)', cases: [WALL] }]), run(3, 'success')];
  const image = [run(1, 'success'), run(2, 'skipped'), run(3, 'failure')];
  const { published, waiting } = publication(ci, image);
  assert.equal(published.url, 'https://example.com/runs/1');
  assert.deepEqual(waiting.map(({ url, because }) => [url, because]), [['https://example.com/runs/2', 'ci'], ['https://example.com/runs/3', 'image']]);
  // The nightly run skips the image too, with nothing wrong.
  assert.deepEqual(publication([run(4, 'success', [], 'schedule')], [run(4, 'skipped')]).waiting, []);
  assert.deepEqual(publication(ci, [...image, run(5, 'success')]).waiting, []);
});

test('a commit whose image only missed its second name has an image; the failed step stays listed', () => {
  const copy = { name: 'publish', step: COPY_STEP };
  const image = [run(1, 'success'), run(3, 'failure', [copy])];
  const { published, waiting } = publication([], image);
  assert.deepEqual([published.url, waiting], ['https://example.com/runs/3', []]);
  assert.deepEqual(groupFailures(image).groups.map((group) => group.name), [`step "${COPY_STEP}" failed without naming a test`]);
  // A failure before the copy, beside it or with no known step leaves the commit without one.
  for (const jobs of [[{ name: 'publish', step: 'Run bash scripts/ci-release-image.sh index' }], [copy, { name: 'build (linux/arm64)', step: 'x' }], []]) {
    assert.equal(publication([], [run(1, 'success'), run(3, 'failure', jobs)]).published.url, 'https://example.com/runs/1');
  }
  const workflow = readFileSync(new URL('../.github/workflows/release-image.yml', import.meta.url), 'utf8');
  assert.ok(workflow.includes(`- name: ${COPY_STEP}\n`), 'the workflow has a step of this name');
});

test('each test runner\'s log names its failed cases, without what changes between runs', () => {
  const stamp = (lines) => lines.map((line) => `2026-12-20T10:00:00.1234567Z ${line}`).join('\n');
  assert.deepEqual(failedCases(stamp([
    '  1) [desktop] › e2e/wall.spec.ts:14:5 › the Wall fits the TV @desktop-only ───',
    '  2 failed',
    '    [desktop] › e2e/wall.spec.ts:14:5 › the Wall fits the TV @desktop-only ',
    '    [mobile] › e2e/wall.spec.ts:14:5 › the Wall fits the TV @desktop-only ',
    '  1 flaky',
    '    [mobile] › e2e/other.spec.ts:3:1 › passed on its second try ',
    '  44 passed (2.3m)',
  ])), [WALL]);
  assert.deepEqual(failedCases(stamp(['✖ copies a backup (31.5ms)', '✔ works (1ms)', 'ℹ fail 1', '✖ failing tests:', '', 'test at scripts/backup.test.mjs:3:1', '✖ copies a backup (31.5ms)', '  Error: no'])), [COPY]);
  assert.deepEqual(failedCases(stamp(['\u001b[31m FAIL \u001b[39m test/a.test.ts > suite > adds', ' FAIL  test/a.test.ts > suite > adds'])), ['test/a.test.ts > suite > adds']);
  assert.deepEqual(failedCases(stamp(['Unit test files that never finished — their test worker exited:', '  test/a.test.ts — while running "adds"', ''])),
    ['test/a.test.ts (its test worker died: while running "adds")']);
  assert.deepEqual(failedCases('npm error code E403'), []);
  assert.equal(caseName('e2e/wall.spec.ts:1440:5 › fits @desktop-only @dev-server'), 'e2e/wall.spec.ts › fits');
  assert.equal(checkName('browser (2)'), 'browser');
  assert.equal(checkName('image build (linux/amd64, amd64, ubuntu-24.04)'), 'image build (linux/amd64, amd64, ubuntu-24.04)');
});

test('the report puts new and returning failures first, and joins cases that failed in the same runs', () => {
  const runs = [
    run(1, 'failure', [{ name: 'browser (1)', cases: ['old one', 'old two'] }]),
    run(2, 'failure', [{ name: 'browser (1)', cases: ['old one', 'old two'] }, { name: 'scripts (1)', cases: [COPY] }]),
  ];
  const ci = groupFailures(runs);
  assert.deepEqual(together(ci.groups).map((entry) => entry.names), [['old one', 'old two'], [COPY]]);
  const text = report({ ci, image: { groups: [], publication: { published: null, waiting: [] } }, days: 14, failedRuns: 2, runs: 2 });
  assert.ok(text.indexOf(COPY) < text.indexOf('old one'));
  assert.equal(text.split('old one').length, 2);
});
