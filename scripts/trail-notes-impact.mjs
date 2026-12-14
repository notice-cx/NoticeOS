// Local Trail Notes release review. Accepts scenario names only. All product
// files belong to this one disposable directory.
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beginReleaseReview } from '../packages/contract/src/release-impact.ts';
import { invokedDirectly } from './invoked-directly.mjs';

const start = Date.UTC(2026, 0, 1);
const watch = {
  id: 'first-save', ref: 'tn-812', asset: 'trailnotes.example', registered_at: new Date(start).toISOString(),
  status: 'open', readings_json: '[]', check_offsets_json: '[7,84]',
};
const plan = {
  original: 'directions-first', changed: 'save-first', audience: 'New mobile visitors',
  event: 'First route saved within one day', criticalAction: 'Opening Directions',
  peoplePerGroup: 3000, expectedPoints: 3, minimumPoints: 2,
};

const cases = {
  early: [22, 32], benefit: [270, 390], small: [330, 330], harm: [390, 270],
  missing: [390, 270], uncertain: [300, 330], 'new-audience': [270, 390],
  broken: null, 'no-permission': null, 'permission-withdrawn': null, 'new-version': null, 'failed-recovery': null,
};

/** Exercise real local link checks, conditional replacement and independent
 * verification. A missing destination can survive a successful restoration. */
export function rehearseImpact(name) {
  if (!Object.hasOwn(cases, name)) throw new Error('Choose one of ' + Object.keys(cases).join(', ') + '.');
  const review = beginReleaseReview(watch, { ...plan, restoreOnRepeatedFailure: name !== 'no-permission' });
  const root = mkdtempSync(join(tmpdir(), 'notice-trail-'));
  const route = join(root, 'route.html');
  const directions = join(root, 'directions.html');
  const read = path => readFileSync(path, 'utf8');
  const link = '<a href="directions.html">Directions</a>';
  const save = '<button>Save</button>';
  const original = link + save;
  const changed = save + (cases[name] ? link : '<a href="missing.html">Directions</a>');
  const works = html => html.includes(link) && read(directions) === 'Bluff trail';
  try {
    writeFileSync(directions, 'Bluff trail');
    writeFileSync(route, original);
    if (!works(read(route))) throw new Error('Original route unavailable.');
    writeFileSync(route, changed);
    const entry = checkedAt => ({
      checkedAt, windowId: watch.id, asset: watch.asset, original: plan.original, changed: plan.changed,
      originalWorks: works(original), changedWorks: works(read(route)), comparison: null,
    });
    const values = cases[name];
    let result;
    if (values) {
      const early = name === 'early';
      const group = converted => ({ converted, exposed: early ? 250 : 3000,
        followed: early ? 250 : 3000, completeDays: early ? 7 : 84 });
      result = review.record({
        ...entry(early ? start + 7 * 86_400_000 : review.due),
        comparison: {
          audience: name === 'new-audience' ? 'Returning visitors' : plan.audience,
          event: plan.event, randomizedByVisitor: true, assignmentsIntact: true,
          original: group(values[0]), changed: { ...group(values[1]), ...(name === 'missing' && { completeDays: 77 }) },
        },
      });
    } else {
      review.record(entry(start + 15 * 60_000));
      result = review.record(entry(start + 18 * 60_000));
      if (name === 'new-version') writeFileSync(route, 'Updated by owner');
      if (result.verdict === 'restore') {
        result = review.recover((previous, current) => {
          if (name === 'permission-withdrawn' || previous !== plan.original || current !== plan.changed) return 'withdrawn';
          const staged = join(root, 'previous.html');
          writeFileSync(staged, original);
          if (read(route) !== changed || read(staged) !== original) return 'superseded';
          renameSync(staged, route);
          if (name === 'failed-recovery') writeFileSync(directions, 'Unavailable');
          return 'written';
        }, () => ({ version: read(route) === original ? plan.original : 'unknown', works: works(read(route)) }));
      }
    }
    return { watch: review.window, plan: review.plan, due: review.due, result, ...review.history(),
      running: read(route) === original ? plan.original : read(route) === changed ? plan.changed : 'other',
      directionsOpen: works(read(route)) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (invokedDirectly(process.argv[1], import.meta.url)) {
  const names = process.argv.slice(2);
  for (const name of names.length ? names : Object.keys(cases)) {
    const { result, plan, entries } = rehearseImpact(name);
    const effect = result.effect;
    console.log(`\nTrail Notes · ${name}\n${result.summary}`);
    if (effect) {
      const { original, changed } = entries.at(-1).check.comparison;
      console.log(`First saves per ${plan.peoplePerGroup} visitors · original ${original.converted}, new ${changed.converted}`);
      console.log(`${effect.points.toFixed(1)} percentage points · approximate 95% range ${effect.low.toFixed(1)} to ${effect.high.toFixed(1)}`);
    }
    console.log(result.next);
  }
}
