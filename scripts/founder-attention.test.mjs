import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const example = path.join(here, 'founder-attention.example.json');
const run = (...args) => spawnSync(process.execPath, [path.join(here, 'founder-attention.mjs'), ...args], { encoding: 'utf8' });

/** The example as if a pilot had produced it, changed by the caller, in a file that is removed afterwards. */
function runPilot(t, change) {
  const file = JSON.parse(readFileSync(example, 'utf8').replaceAll('"rehearsal"', '"pilot"'));
  change?.(file);
  const folder = mkdtempSync(path.join(tmpdir(), 'founder-attention-'));
  t.after(() => rmSync(folder, { recursive: true }));
  const records = path.join(folder, 'records.json');
  writeFileSync(records, JSON.stringify(file));
  return run('--records', records);
}

test('without records it reports no pilot evidence and what a pilot needs', () => {
  const { status, stdout } = run();
  assert.equal(status, 0);
  assert.match(stdout, /Proposal, not an agreed goal/u);
  assert.match(stdout, /Answer: cannot be decided\. There is no pilot evidence\./u);
  assert.match(stdout, /10 founders: can never support it, not supported if 4 or fewer do/u);
  const { pilotSizes, ...report } = JSON.parse(run('--json').stdout);
  assert.equal(report.proposal.status, 'proposed');
  assert.equal(report.baseline.alternative, null);
  assert.equal(pilotSizes.needed.find(row => row.share === 0.95).founders, 48);
});

test('the example is a rehearsal, so its timings are shown apart and settle nothing', () => {
  const { status, stdout } = run('--records', example, '--json');
  assert.equal(status, 0);
  const report = JSON.parse(stdout);
  assert.equal(report.answer, 'cannot be decided');
  assert.equal(report.denominator.enrolled, 0);
  assert.equal(report.rehearsal.minutes, 30);
  assert.deepEqual(report.rehearsal.founders, [{ founder: 'rehearsal-01', typicalWeek: 9, verified: [1] }]);
});

test('names the founder, the missing week and the baseline in the printed report', t => {
  const { stdout } = runPilot(t, file => { file.coverage.pop(); });
  assert.match(stdout, /Met both parts: 0\. Did not: 0\. Evidence missing: 1\./u);
  assert.match(stdout, /rehearsal-01: missing evidence \(week of 2027-03-01: time in Notice, time outside Notice, results of changes\)/u);
  assert.match(stdout, /interventions, unknown for 1 of 4 weeks/u);
  assert.match(stdout, /rehearsal-01: 90\.0 minutes before, unknown during \(pilot weeks missing\)/u);
  assert.match(stdout, /Alternative target: none/u);
});

test('without consent it prints no minutes and asks for the records to be deleted', t => {
  const { stdout } = runPilot(t, file => { file.founders[0].consent = { status: 'withdrawn' }; });
  assert.match(stdout, /rehearsal-01: no consent \(consent withdrawn\)/u);
  assert.match(stdout, /Records without consent, not read: 22\. Delete them from the file\./u);
  assert.doesNotMatch(stdout, /[1-9]\d*\.\d minutes/u);
});

test('refuses a file it can’t use with the reason and no report', t => {
  const refused = runPilot(t, file => { file.founders[0].founder = 'person@example.com'; });
  assert.equal(refused.status, 1);
  assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /founders\.0\.founder: use a code such as founder-01/u);
  assert.equal(run('--recrods', example).status, 1);
});
