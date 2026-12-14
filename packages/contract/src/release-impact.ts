import type { WatchWindowRow } from './create-watch-window.js';

/** A comparison accompanies an existing registration. Its overall metric and
 * threshold verdict are never used as proof of a release effect. */
type Watch = Pick<WatchWindowRow, 'id' | 'asset' | 'ref' | 'registered_at' | 'check_offsets_json' | 'status' | 'readings_json'>;

export interface ReleasePlan {
  original: string;
  changed: string;
  audience: string;
  event: string;
  criticalAction: string;
  peoplePerGroup: number;
  expectedPoints: number;
  minimumPoints: number;
  restoreOnRepeatedFailure: boolean;
}

interface Group {
  exposed: number;
  followed: number;
  converted: number;
  completeDays: number;
}

export interface ReleaseCheck {
  windowId: string;
  asset: string;
  checkedAt: number;
  original: string;
  changed: string;
  /** Independent checks of the agreed action on both versions. */
  originalWorks: boolean | null;
  changedWorks: boolean | null;
  comparison: {
    audience: string;
    event: string;
    randomizedByVisitor: boolean;
    assignmentsIntact: boolean;
    original: Group;
    changed: Group;
  } | null;
}

type Effect = { points: number; low: number; high: number };
type Verdict = 'early' | 'unknown' | 'benefit' | 'small' | 'unclear' | 'harm' |
  'check' | 'stopped' | 'restore' | 'restored' | 'failed';
export interface ReleaseFinding {
  verdict: Verdict;
  summary: string;
  next: string;
  effect: Effect | null;
}

const day = 86_400_000;
const result = (verdict: Verdict, summary: string, next: string, effect: Effect | null = null): ReleaseFinding =>
  Object.freeze({ verdict, summary, next, effect: effect && Object.freeze(effect) });

function complete(group: Group, days: number, people: number): boolean {
  return group.completeDays === days && group.exposed === people && group.followed === people
    && Number.isSafeInteger(group.converted) && group.converted >= 0 && group.converted <= people;
}

function compare(plan: ReleasePlan, sample: ReleaseCheck['comparison'], days: number): ReleaseFinding {
  const n = plan.peoplePerGroup;
  if (!sample || !complete(sample.original, days, n) || !complete(sample.changed, days, n)) {
    return result('unknown', 'The comparison is incomplete.', 'Recover the missing observations for the original dates.');
  }
  if (sample.audience !== plan.audience || sample.event !== plan.event ||
      sample.randomizedByVisitor !== true || sample.assignmentsIntact !== true) {
    return result('unknown', 'The groups are not comparable.', 'Check the audience, event and group assignments before another test.');
  }
  const a = sample.original.converted, b = sample.changed.converted;
  // One fixed final look at two independent proportions. Avoid a normal
  // approximation when successes or failures are sparse in either group.
  if (Math.min(a, b, n - a, n - b) < 10) {
    return result('unclear', 'Too few outcomes to judge the change.', 'Plan a larger comparison before expanding.');
  }
  const p = a / n, q = b / n, points = (b - a) * 100 / n;
  const half = 1.96 * 100 * Math.sqrt((p * (1 - p) + q * (1 - q)) / n);
  const effect = { points, low: points - half, high: points + half };
  const limit = plan.minimumPoints;
  if (effect.low > limit) return result('benefit', 'The improvement clears the agreed minimum.',
    'Review whether to extend the change to a larger group.', effect);
  if (effect.high < -limit) return result('harm', 'The new version performed worse.',
    'Hold the rollout and review restoring the original version.', effect);
  if (effect.low > -limit && effect.high < limit) return result('small', 'The difference is too small to justify expansion.',
    'Retire this test and check the next customer problem.', effect);
  return result('unclear', 'The result is too uncertain.', 'Keep the rollout limited and review whether to test again.', effect);
}

/** Bind the plan to a fresh watch before the trial. A release can have
 * several safety checks but only one final comparison. This review has
 * no deployment credentials and grants no authority to change a product. */
export function beginReleaseReview(watch: Watch, input: ReleasePlan) {
  const offsets: unknown = JSON.parse(watch.check_offsets_json);
  const start = Date.parse(watch.registered_at);
  const plan = Object.freeze({ ...input });
  if (watch.status !== 'open' || !/^\[\s*\]$/u.test(watch.readings_json)
    || ![watch.asset, watch.ref, watch.id, plan.original, plan.changed, plan.audience, plan.event,
      plan.criticalAction].every(value => value.trim()) || plan.original === plan.changed
    || !Number.isSafeInteger(plan.peoplePerGroup) || plan.peoplePerGroup < 1
    || !Number.isFinite(plan.expectedPoints) || !(plan.expectedPoints > 0 && plan.expectedPoints <= 100)
    || !Number.isFinite(plan.minimumPoints) || !(plan.minimumPoints > 0 && plan.minimumPoints < 100)
    || !Number.isFinite(start) || !Array.isArray(offsets) || !offsets.length
    || offsets.length > 10 || new Set(offsets).size !== offsets.length
    || offsets.some(value => !Number.isSafeInteger(value) || value < 1 || value > 365)) {
    throw new Error('Register the release and its comparison before collecting results.');
  }
  const days = Math.max(...offsets);
  // Everyone enrolled on the last day still needs 24 hours to convert.
  const due = start + (days + 1) * day;
  const window = Object.freeze({ ...watch });
  const entries: { check: ReleaseCheck; result: ReleaseFinding }[] = [];
  let recovery: ReleaseFinding | null = null;

  function assess(check: ReleaseCheck, last: ReleaseCheck | undefined): ReleaseFinding {
    if (check.original !== plan.original || check.changed !== plan.changed) {
      return result('stopped', 'A different version is running.', 'Inspect the current release before taking action.');
    }
    if (check.originalWorks !== true) {
      return result('stopped', 'The previous version could not be verified.', 'Check the previous version before any restoration.');
    }
    if (check.changedWorks === false) {
      const fault = plan.criticalAction + ' failed on the new version.';
      if (last?.changedWorks !== false || last.originalWorks !== true) {
        return result('check', fault, 'Pause expansion and repeat the check on both versions.');
      }
      if (plan.restoreOnRepeatedFailure === true) return result('restore', fault, 'Restore only the approved version and verify recovery.');
      return result('stopped', fault, 'Ask the owner to approve restoring the previous version.');
    }
    if (check.changedWorks !== true) return result('check', 'The release check is missing.', 'Repeat the check on both versions.');
    if (check.checkedAt < due) return result('early', 'Still measuring.', 'Wait for the planned review before changing the test.');
    return compare(plan, check.comparison, days);
  }

  function record(input: ReleaseCheck) {
    const last = entries.at(-1);
    if ((last && !['early', 'check'].includes(last.result.verdict)) ||
       input.windowId !== window.id || input.asset !== window.asset ||
       !Number.isSafeInteger(input.checkedAt) || input.checkedAt <= (last?.check.checkedAt ?? start)) {
      throw new Error('Stale or unrelated release check.');
    }
    const comparison = input.comparison;
    const check = Object.freeze({ ...input, comparison: comparison && Object.freeze({
      ...comparison, original: Object.freeze({ ...comparison.original }), changed: Object.freeze({ ...comparison.changed }),
    }) });
    const finding = assess(check, last?.check);
    entries.push(Object.freeze({ check, result: finding }));
    return finding;
  }

  /** A local rehearsal can attempt exactly one conditional restoration.
   * Recheck permission and the running version at the write in the adapter.
   * Do not infer successful recovery from a successful write. */
  function recover(restore: (previous: string, current: string) => 'written' | 'withdrawn' | 'superseded',
    verify: () => { version: string; works: boolean }) {
    if (entries.at(-1)?.result.verdict !== 'restore' || recovery) throw new Error('Restoration blocked.');
    recovery = result('failed', 'Recovery could not be verified.', 'Keep releases paused and investigate. Do not retry automatically.');
    try {
      const receipt = restore(plan.original, plan.changed);
      if (receipt === 'withdrawn') {
        recovery = result('stopped', 'Permission was withdrawn.', 'Ask the owner how to resolve the failure.');
      } else if (receipt === 'superseded') {
        recovery = result('stopped', 'The running version changed.', 'Inspect the newer release before deciding how to recover.');
      } else if (receipt === 'written') {
        const observed = verify();
        if (observed.version === plan.original && observed.works === true) {
          recovery = result('restored', 'The previous version works again.', 'Keep releases paused and investigate the failed change.');
        }
      }
    } catch {
      // A lost reply can arrive after a write. Never issue the same action twice.
    }
    return recovery;
  }

  return { window, plan, due, record, recover, history: () => ({ entries: [...entries], recovery }) };
}

/** Existing totals are before-and-after signals only. Keep the next step
 * separate from the measured effect of a randomized release. */
export const watchNextStep = {
  ship_confirmed: 'Compare against an unchanged group before expanding. Other changes could explain the improvement.',
  kill_confirmed: 'Check whether customers can still complete the affected action before deciding to restore.',
  inconclusive: 'Check whether another test could change the decision before investing more.',
  unmeasurable: 'Check the source and missing dates before repeating the comparison.',
} as const;
