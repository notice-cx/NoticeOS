import { expect, it } from 'vitest';
import { selectNextWork, type ProductWork, type WorkSignal } from '../src/work-selection.js';

const downloads: WorkSignal = {
  productId: 'sample', kind: 'finding', key: 'downloads', title: 'Start a new download',
  evidence: '9 downloads', quality: 'current', concern: 'improvement', supports: 'Increase downloads',
};
const issue: WorkSignal = {
  ...downloads, kind: 'alert', key: '1', title: 'Signups dropped', evidence: '6 signups',
  concern: 'harm', supports: null,
};
function choose(overrides: Partial<ProductWork>) {
  return selectNextWork({
    productId: 'sample', goal: 'Increase downloads', signals: [downloads], stopped: [],
    tasks: [], measuring: [], ...overrides,
  });
}

it('combines repeated observations, respects a changed goal and reuses the matching open task', () => {
  const exportFile = { ...downloads, key: 'export', supports: 'Increase exports' };
  const another = { ...downloads, key: 'another' };
  const signals = [another, another, downloads, exportFile];
  const tasks = [
    { ...downloads, taskId: 'ex-1', status: 'closed' as const },
    { ...downloads, taskId: 'ex-2', status: 'open' as const },
  ];
  expect(choose({ signals, tasks })).toMatchObject({
    mode: 'prepare', source: { key: 'downloads' }, task: { taskId: 'ex-2' }, mayPublish: false,
  });
  expect(choose({ signals, tasks, goal: 'Increase exports' })?.source.key).toBe('export');
  expect(choose({ signals, tasks, stopped: [downloads] })?.source.key).toBe('another');
  expect(choose({ signals, tasks, goal: null })).toBeNull();
  expect(choose({ signals: [{ ...issue, productId: 'elsewhere' }] })).toBeNull();
});

it('interrupts work for current harm, including during a comparison, without granting permission to change it', () => {
  const signals = [downloads, issue];
  expect(choose({ signals, stopped: [issue], measuring: [null] })).toMatchObject({
    source: { key: issue.key }, mode: 'protect', mayPublish: false, success: expect.any(String), stop: expect.any(String),
  });
  expect(choose({ measuring: [null] })?.mode).toBe('wait');
  expect(choose({ measuring: [downloads] })?.mode).toBe('wait');
  expect(choose({ measuring: [{ ...downloads, kind: 'alert' }] })?.mode).toBe('prepare');
  expect(choose({ signals: [downloads, { ...issue, quality: 'stale' }] })?.mode).toBe('prepare');
});

it('limits work when evidence is incomplete, the task list is stale or an earlier attempt needs review', () => {
  expect(choose({ tasks: null })?.mode).toBe('check');
  expect(choose({ signals: [{ ...downloads, quality: 'partial' }] })?.mode).toBe('check');
  expect(choose({ signals: [{ ...downloads, quality: 'stale' }] })?.mode).toBe('wait');
  expect(choose({ tasks: [{ ...downloads, taskId: 'ex-1', status: 'closed' }] })?.mode).toBe('check');
  expect(choose({ signals: [{ ...downloads, prior: 'little-effect' }] })).toBeNull();
  const previous = { ...downloads, key: 'previous', prior: 'harm' as const, supports: null };
  expect(choose({ signals: [downloads, previous] })).toMatchObject({ mode: 'check', source: { key: 'previous' } });
});
