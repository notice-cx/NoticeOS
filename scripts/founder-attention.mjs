// Judge a file of pilot records against the proposed founder time and improvement target.
// node scripts/founder-attention.mjs [--records FILE] [--json]
//
// Without a file it says that there is no pilot evidence and prints how many
// founders a pilot needs. It reads that one file and nothing else: no store, no
// network, no event, and it writes nothing. docs/28-founder-attention.md
// defines the terms and holds the pilot plan.
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { decidingCounts, evaluateAttention, foundersToDecide } from '../packages/contract/src/founder-attention.ts';
import { invokedDirectly } from './invoked-directly.mjs';

const NO_RECORDS = { schemaVersion: 1, asOf: '1970-01-01T00:00:00Z', baselineWeeks: 4, pilotWeeks: 12,
  founders: [], coverage: [], sessions: [], interventions: [], improvements: [] };

const percent = share => `${(share * 100).toFixed(1)}%`;
// Rounded up, so a founder just over the limit never reads as being on it.
const minutes = value => value === null ? 'unknown' : (Math.ceil(value * 10 - 1e-6) / 10).toFixed(1);
const change = cut => cut < 0 ? `${-cut}% more` : `${cut}% less`;

/** What a pilot of each size can show, with complete evidence for everyone. */
function pilotSizes() {
  return {
    counts: [5, 10, 17, 30, 50].map(founders => ({ founders, ...decidingCounts(founders) })),
    needed: [0.95, 0.9, 0.6, 0.5].map(share => ({ share, founders: foundersToDecide(share) })),
  };
}

function countInterventions(weeks) {
  const known = weeks.filter(week => week.required !== null);
  const total = need => known.reduce((sum, week) => sum + week[need], 0);
  if (!known.length) return 'interventions unknown';
  const unknown = weeks.length - known.length;
  return `${total('required')} required and ${total('chosen')} chosen interventions${unknown ? `, unknown for ${unknown} of ${weeks.length} weeks` : ''}`;
}

function reportLines(report) {
  const { proposal, denominator, best, worst, share, baseline, rehearsal, leftOut } = report;
  const lines = [
    'Proposal, not an agreed goal:',
    `  At least ${proposal.founders * 100}% of pilot founders with ${proposal.fewestProducts} to ${proposal.mostProducts} products spend at most ${proposal.minutesPerWeek} minutes`,
    `  in a typical week directing Notice and get a verified improvement every ${proposal.weeksPerImprovement} weeks.`,
    '',
    `Answer: ${report.answer}. ${denominator.enrolled ? report.reason : 'There is no pilot evidence.'}`,
  ];
  if (denominator.enrolled) {
    lines.push('', `Pilot founders: ${denominator.enrolled}. In the proposal: ${denominator.inside}. Outside it: ${denominator.outside}.`,
      `  Met both parts: ${report.met}. Did not: ${report.notMet}. Evidence missing: ${report.missing}.`,
      `  If the missing evidence turned out well: ${best.met} of ${best.of}. If it turned out badly: ${worst.met} of ${worst.of}.`,
      `  Share of founders, allowing for both: ${percent(share.low)} to ${percent(share.high)} (95% range).`, '');
    for (const row of report.founders) {
      lines.push(`${row.founder}: ${row.standing}${row.because.length ? ` (${row.because.join('; ')})` : ''}`);
      if (row.weeks.length) lines.push(`  ${minutes(row.typicalWeek)} minutes in a typical week. Verified improvements per four weeks: ${row.verified.map(count => count ?? 'unknown').join(', ')}.`,
        `  ${countInterventions(row.weeks)}. Results that don't count as verified: ${row.unverifiedResults}.`);
    }
    lines.push('', 'Other ways to read the proposal:');
    for (const row of report.otherReadings) lines.push(`  ${row.reading}: ${row.answer}. Met ${row.met}, did not ${row.notMet}, missing ${row.missing}.`);
    lines.push('', 'Compared with the weeks before Notice:',
      `  Already at ${proposal.minutesPerWeek} minutes or less: ${baseline.alreadyWithin.founders} of ${baseline.alreadyWithin.of} founders with a complete baseline.`);
    for (const row of baseline.founders) lines.push(`  ${row.founder}: ${minutes(row.before)} minutes before, ${minutes(row.during)} during${row.because ? ` (${row.because})` : `, ${change(row.cut)}`}`);
    lines.push(`  Alternative target: ${baseline.alternative ? `${baseline.alternative.statement} ` : 'none. '}${baseline.reason}`);
  }
  lines.push('', `Rehearsals, never counted above: ${rehearsal.records} records, ${minutes(rehearsal.minutes)} minutes directing Notice.`);
  for (const row of rehearsal.founders) lines.push(`  ${row.founder}: ${minutes(row.typicalWeek)} minutes in a typical week`);
  if (leftOut.studyMinutes) lines.push(`Time on the pilot itself, not counted: ${minutes(leftOut.studyMinutes)} minutes.`);
  if (leftOut.outsideMeasuredWeeks) lines.push(`Records outside the measured weeks, not counted: ${leftOut.outsideMeasuredWeeks}.`);
  if (leftOut.withoutConsent) lines.push(`Records without consent, not read: ${leftOut.withoutConsent}. Delete them from the file.`);
  return lines;
}

function sizeLines({ counts, needed }) {
  return ['', 'What a pilot of this size can show, with complete evidence for every founder:',
    ...counts.map(row => `  ${row.founders} founders: ${row.supportedFrom === null ? 'can never support it' : `supported if ${row.supportedFrom} or more meet both parts`}, `
      + `not supported if ${row.notSupportedTo} or fewer do`),
    'Founders needed for an 80% chance of an answer:',
    ...needed.map(row => `  ${row.founders} if ${Math.round(row.share * 100)}% of founders really meet both parts`)];
}

if (invokedDirectly(process.argv[1], import.meta.url)) {
  try {
    const { values } = parseArgs({ args: process.argv.slice(2).filter(arg => arg !== '--'),
      options: { records: { type: 'string' }, json: { type: 'boolean' } } });
    const report = evaluateAttention(values.records ? JSON.parse(readFileSync(values.records, 'utf8')) : NO_RECORDS);
    const sizes = pilotSizes();
    console.log(values.json ? JSON.stringify({ ...report, pilotSizes: sizes }, null, 2)
      : [...reportLines(report), ...(report.denominator.enrolled ? [] : sizeLines(sizes))].join('\n'));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
