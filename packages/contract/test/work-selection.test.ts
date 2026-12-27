import { describe, expect, it } from 'vitest';
import { selectNextWork, type NextWork, type ProductWork, type WorkSignal } from '../src/work-selection.js';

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

describe('what the last result changes', () => {
  const past = { id: 'check-1', summary: 'Downloads measured against a group without the change.', compared: true, tasks: ['ex-1'] };
  const after = (prior: WorkSignal['prior'], more: Partial<WorkSignal> = {}, input: Partial<ProductWork> = {}) =>
    choose({ signals: [{ ...downloads, prior, past, ...more }], ...input })!;
  const priors = ['gain', 'little-effect', 'unclear', 'unmeasured', 'harm'] as const;

  it('gives each outcome its own next step, names the result behind it and never a permission', () => {
    const steps = priors.map(prior => after(prior));
    expect(steps.map(step => step.mode)).toEqual(['prepare', 'wait', 'check', 'check', 'check']);
    for (const read of [(step: NextWork) => step.success, (step: NextWork) => step.stop, (step: NextWork) => step.why]) {
      expect(new Set(steps.map(read)).size).toBe(priors.length);
    }
    for (const step of steps) {
      expect(step.past).toBe(past);
      expect(step.why).toContain(past.summary);
      expect(step.mayPublish).toBe(false);
    }
  });

  it('puts a harm first and moves nothing else up or down for one result', () => {
    const other = { ...downloads, key: 'other' };
    const first = (prior: WorkSignal['prior'], reverse = false) => {
      const signals = [{ ...downloads, prior, past }, other];
      return choose({ signals: reverse ? signals.reverse() : signals })?.source.key;
    };
    expect(first('harm', true)).toBe('downloads');
    // A proven gain keeps the place it would have had without one.
    expect([first('gain'), first('gain', true)]).toEqual([first(undefined), first(undefined, true)]);
    expect(first('unclear')).toBe('other');
  });

  it('sets a small difference aside, says so beside the next idea, and returns to it only when it is filed again', () => {
    const missed = { ...downloads, prior: 'little-effect' as const, past };
    const other = { ...downloads, key: 'other', title: 'Shorten the form' };
    expect(choose({ signals: [missed, other] })).toMatchObject({
      source: { key: 'other' }, setAside: [{ source: { key: 'downloads' }, past: { id: 'check-1' } }],
    });
    const task = (taskId: string, status: 'open' | 'closed') => ({ ...downloads, taskId, status });
    expect(choose({ signals: [missed], tasks: [task('ex-1', 'open')] })?.mode).toBe('wait');
    expect(choose({ signals: [missed], tasks: [task('ex-2', 'closed')] })?.mode).toBe('wait');
    expect(choose({ signals: [missed], tasks: [task('ex-2', 'open')] })).toMatchObject({ mode: 'check', past: { id: 'check-1' } });
    expect(choose({ signals: [{ ...missed, past: { ...past, tasks: [] } }], tasks: [task('ex-2', 'open')] })?.mode).toBe('wait');
  });

  it('still protects customers, and still checks the evidence behind a gain', () => {
    expect(after('little-effect', { concern: 'harm' }).mode).toBe('protect');
    expect(after('gain', { quality: 'partial' }).mode).toBe('check');
    expect(after('gain', {}, { tasks: null }).mode).toBe('check');
    expect(after('gain', { concern: 'risk' }).mode).toBe('check');
    expect(after('gain', {}, { measuring: [downloads] }).mode).toBe('wait');
  });

  it('holds similar work after an incident until the hold is gone, whatever later results say', () => {
    const held = [{ change: 'copy' as const, reason: 'A headline hid the price.' }];
    const kind = (change?: WorkSignal['change'], more: Partial<WorkSignal> = {}, input: Partial<ProductWork> = {}) =>
      choose({ signals: [{ ...downloads, change, ...more }], held, ...input })!;
    expect(kind('copy')).toMatchObject({ mode: 'wait', why: expect.stringContaining('A headline hid the price.') });
    expect(kind('copy', { prior: 'gain', past }).mode).toBe('wait');
    expect(kind('template').mode).toBe('prepare');
    // An unrecorded kind may be the one on hold.
    expect(kind(undefined).mode).toBe('check');
    // A hold stops changes, not the look at a problem.
    expect(kind('copy', { concern: 'risk' }).mode).toBe('check');
    expect(kind('copy', { concern: 'harm' }).mode).toBe('protect');
    expect(kind('copy', {}, { held: [] }).mode).toBe('prepare');
  });

  it('places a repeatedly overestimated kind of change after an equal idea, and never past a more urgent one', () => {
    const history = ['a', 'b', 'c'].map((id, index) =>
      ({ id, change: 'copy' as const, closedAt: `2026-06-0${index + 1}T00:00:00Z`, expectedPct: 4, pct: 0 }));
    const copy = { ...downloads, change: 'copy' as const, likelihood: 0.6 };
    const template = { ...downloads, key: 'template', change: 'template' as const };
    expect(choose({ signals: [copy, template] })).toMatchObject({ source: { key: 'downloads' } });
    expect(choose({ signals: [copy, template], history: history.slice(1) })).toMatchObject({ source: { key: 'downloads' } });
    expect(choose({ signals: [copy, template], history })).toMatchObject({ source: { key: 'template' } });
    expect(choose({ signals: [copy], history })).toMatchObject({
      mode: 'prepare', prediction: { stated: 0.6, adjusted: 0.4, results: ['c', 'b', 'a'] }, mayPublish: false,
    });
    expect(choose({ signals: [template, { ...copy, concern: 'risk' }], history })?.source.key).toBe('downloads');
  });
});
