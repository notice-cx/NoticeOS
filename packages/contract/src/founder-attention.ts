/** Judges whether founders spend little time directing Notice and still get
 * verified improvements, from records a person prepared. It records nothing,
 * reads no store and sets no goal. docs/28-founder-attention.md defines every
 * term used here. */
import { z } from 'zod';
import { calendarDayStart, calendarOffset } from './reporting-calendar.mjs';

/** Proposed, not agreed. No installation setting or Goal holds these numbers. */
export const ATTENTION_PROPOSAL = Object.freeze({
  status: 'proposed', founders: 0.8, fewestProducts: 2, mostProducts: 5,
  minutesPerWeek: 15, weeksPerImprovement: 4,
});

const MINUTE = 60_000;
/** A longer pause between two interactions on one device ends active time. */
export const IDLE_AFTER_MINUTES = 5;
/** Counted after the last interaction before a pause, for reading the screen. */
export const LAST_LOOK_MINUTES = 1;
const LONGEST_STATED_SPAN = 24 * 60 * MINUTE;
const CONFIDENCE = 0.95;

/** Required: work or safe operation was waiting, and only the founder could
 * release it. Chosen: agents would have carried on without it. */
export const INTERVENTIONS = Object.freeze({
  approval: 'required', answer: 'required', reconnect: 'required', recovery: 'required',
  goal: 'chosen', priority: 'chosen', correction: 'chosen', pause: 'chosen',
  finding: 'chosen', alert: 'chosen', review: 'chosen',
} as const);
type InterventionKind = keyof typeof INTERVENTIONS;

const TIME_PARTS = ['notice-time', 'outside-time'] as const;
const PARTS = [...TIME_PARTS, 'interventions', 'results'] as const;
type Part = typeof PARTS[number];
const PART_NAMES: Readonly<Record<Part, string>> = {
  'notice-time': 'time in Notice', 'outside-time': 'time outside Notice',
  interventions: 'interventions', results: 'results of changes',
};

// A code, never a name or an address: this file must not identify a person.
const code = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/u, 'use a code such as founder-01, never a name or an email address');
const monday = z.iso.date().refine(day => new Date(`${day}T12:00:00Z`).getUTCDay() === 1, 'weeks start on a Monday');
const instant = z.iso.datetime({ offset: true });
const mark = { founder: code, evidence: z.enum(['pilot', 'rehearsal']) };
const timeZone = z.string().refine(zone => {
  try { return !!new Intl.DateTimeFormat('en', { timeZone: zone }); } catch { return false; }
}, 'use an IANA time zone name');
/** `notice` is directing Notice, wherever it happens. `other` is the same
 * improvement work done without Notice. `study` is time spent on the pilot itself. */
const work = z.enum(['notice', 'other', 'study']);

const attentionRecordsSchema = z.strictObject({
  schemaVersion: z.literal(1),
  /** When the records were gathered. A week that ends later is not complete. */
  asOf: instant,
  baselineWeeks: z.int().min(1).max(52),
  pilotWeeks: z.int().min(4).max(104).multipleOf(ATTENTION_PROPOSAL.weeksPerImprovement),
  founders: z.array(z.strictObject({
    ...mark,
    /** Live products when the founder enrolled. Null when nobody recorded it. */
    products: z.int().min(0).nullable(),
    timeZone,
    consent: z.discriminatedUnion('status', [
      z.strictObject({ status: z.literal('given'), on: z.iso.date() }),
      z.strictObject({ status: z.enum(['not-asked', 'declined', 'withdrawn']) }),
    ]),
    baselineStart: monday.nullable(),
    pilotStart: monday.nullable(),
  })),
  /** What was recorded in full that week. A part left out is missing, so an
   * absent row is a missing week and a complete week without time is zero. */
  coverage: z.array(z.strictObject({ ...mark, week: monday, complete: z.array(z.enum(PARTS)) })),
  /** `device` holds the moments of each interaction. `stated` is a span the
   * founder wrote down, which has no pauses to take out. */
  sessions: z.array(z.discriminatedUnion('source', [
    z.strictObject({ ...mark, work, source: z.literal('device'), device: code, activity: z.array(instant).min(1) }),
    z.strictObject({ ...mark, work, source: z.literal('stated'), from: instant, to: instant }),
  ])),
  interventions: z.array(z.strictObject({
    ...mark, id: code, at: instant,
    kind: z.enum(Object.keys(INTERVENTIONS) as [InterventionKind, ...InterventionKind[]]),
  })),
  /** One row per change with a final result, dated by that result. */
  improvements: z.array(z.strictObject({
    ...mark, id: code, on: z.iso.date(), work: z.enum(['notice', 'other']),
    result: z.enum(['improved', 'unclear', 'worse', 'unmeasured', 'reversed']),
    basis: z.enum(['comparison', 'before-after', 'stated']),
  })),
});
type AttentionRecords = z.infer<typeof attentionRecordsSchema>;
type Founder = AttentionRecords['founders'][number];
type Session = AttentionRecords['sessions'][number];
type Improvement = AttentionRecords['improvements'][number];

/** Refuses a file that contradicts itself. It never repairs one. */
function readAttentionRecords(value: unknown): AttentionRecords {
  const parsed = attentionRecordsSchema.safeParse(value);
  if (!parsed.success) {
    const problems = parsed.error.issues.slice(0, 5).map(issue => `${issue.path.join('.') || 'file'}: ${issue.message}`);
    throw new Error(`The records can't be used.\n${problems.join('\n')}`);
  }
  const records = parsed.data;
  const refuse = (problem: string): never => { throw new Error(`The records can't be used.\n${problem}`); };
  const founders = new Map<string, Founder>();
  for (const founder of records.founders) {
    if (founders.has(founder.founder)) refuse(`${founder.founder} is listed twice.`);
    const { baselineStart, pilotStart } = founder;
    if (baselineStart && pilotStart && calendarOffset(baselineStart, records.baselineWeeks * 7) > pilotStart) {
      refuse(`${founder.founder}: the baseline weeks must end before the pilot starts.`);
    }
    founders.set(founder.founder, founder);
  }
  const asOf = Date.parse(records.asOf);
  const check = (row: { founder: string; evidence: string }, what: string, at?: number) => {
    const founder = founders.get(row.founder) ?? refuse(`A ${what} names ${row.founder}, who isn't listed.`);
    if (founder.evidence === 'rehearsal' && row.evidence === 'pilot') refuse(`${row.founder} is a rehearsal and can't have a pilot ${what}.`);
    if (at !== undefined && at > asOf) refuse(`${row.founder} has a ${what} dated after the records were gathered.`);
  };
  /** The same row twice is one row. Two versions of one row are a contradiction. */
  const unique = <T extends { founder: string; evidence: string }>(rows: readonly T[], what: string, id: (row: T) => string): T[] => {
    const seen = new Map<string, string>();
    return rows.filter(row => {
      const key = `${row.founder} ${row.evidence} ${id(row)}`, body = JSON.stringify(row), before = seen.get(key);
      if (before !== undefined && before !== body) refuse(`${row.founder} has two different versions of ${what} ${id(row)}.`);
      seen.set(key, body);
      return before === undefined;
    });
  };
  for (const row of records.coverage) check(row, 'coverage row');
  for (const row of records.sessions) {
    if (row.source === 'stated') {
      const from = Date.parse(row.from), to = Date.parse(row.to);
      if (to <= from || to - from > LONGEST_STATED_SPAN) refuse(`${row.founder} has a session that ends before it starts or lasts over a day.`);
      check(row, 'session', to);
    } else check(row, 'session', Math.max(...row.activity.map(at => Date.parse(at))));
  }
  for (const row of records.interventions) check(row, 'intervention', Date.parse(row.at));
  for (const row of records.improvements) check(row, 'result', Date.parse(`${row.on}T00:00:00Z`) - 14 * 60 * MINUTE);
  return {
    ...records,
    coverage: unique(records.coverage, 'the week', row => row.week),
    interventions: unique(records.interventions, 'intervention', row => row.id),
    improvements: unique(records.improvements, 'result', row => row.id),
  };
}

const dayStarts = new Map<string, number>();
/** Midnight in a founder's time zone. Every record asks for one of a few days. */
function dayStart(day: string, zone: string): number {
  const key = `${day} ${zone}`, known = dayStarts.get(key);
  if (known !== undefined) return known;
  const at = calendarDayStart(day, zone);
  dayStarts.set(key, at);
  return at;
}

type Span = readonly [from: number, to: number];

/** Active time on one device starts at an interaction and stops shortly after
 * the last one before a pause. A stated span is taken as written. */
function activeSpans(session: Session): Span[] {
  if (session.source === 'stated') return [[Date.parse(session.from), Date.parse(session.to)]];
  const times = session.activity.map(at => Date.parse(at)).sort((a, b) => a - b);
  const spans: Span[] = [];
  let from = times[0]!, last = from;
  for (const at of times) {
    if (at - last > IDLE_AFTER_MINUTES * MINUTE) {
      spans.push([from, last + LAST_LOOK_MINUTES * MINUTE]);
      from = at;
    }
    last = at;
  }
  return [...spans, [from, last + LAST_LOOK_MINUTES * MINUTE]];
}

/** Minutes covered between two moments. Overlapping devices count once. */
function minutesWithin(spans: readonly Span[], start: number, end: number): number {
  let total = 0, reached = start;
  for (const [from, to] of [...spans].sort((a, b) => a[0] - b[0])) {
    const begin = Math.max(from, reached), stop = Math.min(to, end);
    if (stop > begin) { total += stop - begin; reached = stop; }
  }
  return total / MINUTE;
}

interface AttentionWeek {
  week: string;
  /** Minutes directing Notice, or null when that week's time is not complete. */
  minutes: number | null;
  /** What was recorded, complete or not: the least the founder can have spent. */
  recordedMinutes: number;
  /** Improvement work with and without Notice, for the comparison with the baseline. */
  allMinutes: number | null;
  required: number | null;
  chosen: number | null;
  missing: Part[];
}
interface Observation {
  consented: boolean;
  weeks: AttentionWeek[];
  results: readonly Improvement[];
}

const forFounder = <T extends { founder: string; evidence: string }>(rows: readonly T[], founder: Founder) =>
  rows.filter(row => row.founder === founder.founder && row.evidence === founder.evidence);

function observe(records: AttentionRecords, founder: Founder, first: string | null, count: number,
  timeParts: readonly Part[] = TIME_PARTS): Observation {
  const consented = founder.consent.status === 'given';
  if (!consented || first === null) return { consented, weeks: [], results: [] };
  const midnight = (day: string) => dayStart(day, founder.timeZone);
  const spans = (kinds: readonly string[]) => forFounder(records.sessions, founder)
    .filter(session => kinds.includes(session.work)).flatMap(activeSpans);
  const directing = spans(['notice']), improving = spans(['notice', 'other']);
  const coverage = new Map(forFounder(records.coverage, founder).map(row => [row.week, row.complete]));
  const interventions = forFounder(records.interventions, founder);
  const weeks = Array.from({ length: count }, (_, index): AttentionWeek => {
    const week = calendarOffset(first, index * 7);
    const start = midnight(week), end = midnight(calendarOffset(week, 7));
    const complete = end <= Date.parse(records.asOf) ? coverage.get(week) ?? [] : [];
    const missing = PARTS.filter(part => !complete.includes(part)
      && (timeParts.includes(part) || !TIME_PARTS.some(name => name === part)));
    const timed = !timeParts.some(part => missing.includes(part));
    const recordedMinutes = minutesWithin(directing, start, end);
    const count = (need: 'required' | 'chosen') => missing.includes('interventions') ? null : interventions
      .filter(row => INTERVENTIONS[row.kind] === need && Date.parse(row.at) >= start && Date.parse(row.at) < end).length;
    return {
      week, minutes: timed ? recordedMinutes : null, recordedMinutes,
      allMinutes: timed ? minutesWithin(improving, start, end) : null,
      required: count('required'), chosen: count('chosen'), missing,
    };
  });
  const after = calendarOffset(first, count * 7);
  return {
    consented, weeks,
    results: forFounder(records.improvements, founder).filter(row => row.on >= first && row.on < after),
  };
}

function middle(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b), half = sorted.length / 2;
  return (sorted[Math.ceil(half) - 1]! + sorted[Math.floor(half)]!) / 2;
}
const improved = (row: Improvement, basis: readonly Improvement['basis'][] = ['comparison']) =>
  row.result === 'improved' && basis.includes(row.basis);

interface Reading { week: 'typical' | 'every'; basis: readonly Improvement['basis'][] }
const PROPOSED_READING: Reading = { week: 'typical', basis: ['comparison'] };

interface Judgement {
  complete: boolean;
  /** Whether the founder meets both parts whatever the missing evidence says. */
  must: boolean;
  /** Whether the founder can still meet both parts. */
  could: boolean;
  periods: { verified: number; complete: boolean }[];
}

function judge({ consented, weeks, results }: Observation, reading: Reading): Judgement {
  if (!consented || !weeks.length) return { complete: false, must: false, could: true, periods: [] };
  const size = ATTENTION_PROPOSAL.weeksPerImprovement;
  const periods = Array.from({ length: weeks.length / size }, (_, index) => {
    const part = weeks.slice(index * size, (index + 1) * size), end = calendarOffset(part[0]!.week, size * 7);
    return {
      verified: results.filter(row => row.work === 'notice' && improved(row, reading.basis) && row.on >= part[0]!.week && row.on < end).length,
      complete: part.every(week => !week.missing.includes('results')),
    };
  });
  const within = (values: readonly number[]) =>
    (reading.week === 'every' ? Math.max(...values) : middle(values)) <= ATTENTION_PROPOSAL.minutesPerWeek;
  return {
    complete: weeks.every(week => week.minutes !== null) && periods.every(period => period.complete),
    must: within(weeks.map(week => week.minutes ?? Infinity)) && periods.every(period => period.verified > 0),
    could: within(weeks.map(week => week.recordedMinutes)) && periods.every(period => period.verified > 0 || !period.complete),
    periods,
  };
}

/** Chance of each number of successes among `of`, when each has the same chance. */
function chances(of: number, share: number): number[] {
  // Kept off 0 and 1, where a logarithm would turn an impossible count into NaN.
  const chance = Math.min(1 - 1e-12, Math.max(1e-12, share));
  let ways = 0;
  return Array.from({ length: of + 1 }, (_, met) => {
    if (met > 0) ways += Math.log((of - met + 1) / met);
    return Math.exp(ways + met * Math.log(chance) + (of - met) * Math.log1p(-chance));
  });
}
const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);
const TAIL = (1 - CONFIDENCE) / 2;

/** Exact 95% (Clopper-Pearson) range for a share. No founders allows any share. */
export function shareRange(met: number, of: number): { low: number; high: number } {
  const solve = (above: (share: number) => boolean) => {
    let low = 0, high = 1;
    for (let step = 0; step < 60; step++) {
      const share = (low + high) / 2;
      if (above(share)) high = share; else low = share;
    }
    return (low + high) / 2;
  };
  return {
    low: met <= 0 ? 0 : solve(share => sum(chances(of, share).slice(met)) > TAIL),
    high: met >= of ? 1 : solve(share => sum(chances(of, share).slice(0, met + 1)) < TAIL),
  };
}

type AttentionAnswer = 'supported' | 'not supported' | 'cannot be decided';
const answerFor = (low: number, high: number): AttentionAnswer => low >= ATTENTION_PROPOSAL.founders ? 'supported'
  : high < ATTENTION_PROPOSAL.founders ? 'not supported' : 'cannot be decided';

/** How many founders must meet both parts to settle the proposal either way,
 * with complete evidence for everyone. Null where no result can settle it. */
export function decidingCounts(of: number): { supportedFrom: number | null; notSupportedTo: number | null } {
  // The range excludes the proposed share exactly when a result this far from
  // it would be a chance of less than one tail, were the share the proposed one.
  const chance = chances(of, ATTENTION_PROPOSAL.founders);
  let supportedFrom = of + 1, notSupportedTo = -1;
  for (let above = 0; supportedFrom > 0 && (above += chance[supportedFrom - 1]!) <= TAIL;) supportedFrom--;
  for (let below = 0; notSupportedTo < of && (below += chance[notSupportedTo + 1]!) < TAIL;) notSupportedTo++;
  return { supportedFrom: supportedFrom > of ? null : supportedFrom, notSupportedTo: notSupportedTo < 0 ? null : notSupportedTo };
}

/** Fewest founders for an 80% chance of settling the proposal, if this share of
 * founders really meets it. The chance rises unevenly, so it must also hold for
 * every larger group up to the limit. Null when the limit is too small. */
export function foundersToDecide(trueShare: number, limit = 300): number | null {
  let needed: number | null = null;
  for (let of = limit; of >= 1; of--) {
    const { supportedFrom, notSupportedTo } = decidingCounts(of), chance = chances(of, trueShare);
    const settled = trueShare >= ATTENTION_PROPOSAL.founders
      ? chance.slice(supportedFrom ?? of + 1) : chance.slice(0, (notSupportedTo ?? -1) + 1);
    if (sum(settled) < 0.8) break;
    needed = of;
  }
  return needed;
}

interface Subject { founder: Founder; pilot: Observation }
interface AttentionTally {
  met: number;
  notMet: number;
  missing: number;
  /** If every missing piece of evidence turned out well, or badly. */
  best: { met: number; of: number };
  worst: { met: number; of: number };
  /** Allows for missing evidence and for the number of founders. */
  share: { low: number; high: number };
  answer: AttentionAnswer;
  reason: string;
}

function tally(subjects: readonly Subject[], reading: Reading): AttentionTally {
  const best = { met: 0, of: 0 }, worst = { met: 0, of: 0 };
  let met = 0, notMet = 0, missing = 0;
  for (const { founder, pilot } of subjects) {
    const { complete, must, could } = judge(pilot, reading);
    // An unknown number of products may put the founder outside the proposal.
    const inside = founder.products !== null;
    if (!complete || !inside) missing++; else if (must) met++; else notMet++;
    if (inside || could) { best.of++; best.met += Number(could); }
    if (inside || !must) { worst.of++; worst.met += Number(must); }
  }
  const low = shareRange(worst.met, worst.of).low, high = shareRange(best.met, best.of).high;
  const answer = answerFor(low, high);
  return { met, notMet, missing, best, worst, share: { low, high }, answer, reason: explain(answer, best, worst, missing) };
}

function explain(answer: AttentionAnswer, best: AttentionTally['best'], worst: AttentionTally['worst'], missing: number): string {
  const target = `${ATTENTION_PROPOSAL.founders * 100}%`;
  if (answer === 'supported') return `At least ${worst.met} of ${worst.of} founders met both parts. That puts the share at ${target} or more, allowing for chance and missing evidence.`;
  if (answer === 'not supported') return `At most ${best.met} of ${best.of} founders met both parts. That puts the share below ${target}, allowing for chance and missing evidence.`;
  if (!best.of) return `The records hold no pilot founder with ${ATTENTION_PROPOSAL.fewestProducts} to ${ATTENTION_PROPOSAL.mostProducts} products.`;
  const alone = ({ met, of }: AttentionTally['best']) => { const { low, high } = shareRange(met, of); return answerFor(low, high); };
  if (missing && (alone(best) === 'supported' || alone(worst) === 'not supported')) {
    return `The answer depends on founders with missing evidence (${missing}).`;
  }
  const { supportedFrom, notSupportedTo } = decidingCounts(best.of);
  const needed = supportedFrom === null ? `${best.of} can't support it even if all of them meet both parts`
    : `with ${best.of}, at least ${supportedFrom} must meet both parts to support it`;
  const against = notSupportedTo === null ? '' : ` and at most ${notSupportedTo} to count against it`;
  return `Too few founders to tell the share from ${target}: ${needed}${against}.${missing ? ` Evidence is also missing for ${missing}.` : ''}`;
}

type FounderStanding = 'met' | 'not met' | 'missing evidence' | 'no consent' | 'outside the proposal';
interface FounderAttention {
  founder: string;
  products: number | null;
  standing: FounderStanding;
  /** Why the founder has this standing, and everything that is missing. */
  because: string[];
  /** Minutes directing Notice in the middle week, or null without every week. */
  typicalWeek: number | null;
  weeks: AttentionWeek[];
  /** Verified improvements per four weeks, or null where results are missing. */
  verified: (number | null)[];
  /** Results that do not count as verified, such as a before-and-after check. */
  unverifiedResults: number;
}

const outside = ({ products }: Founder) => products !== null
  && (products < ATTENTION_PROPOSAL.fewestProducts || products > ATTENTION_PROPOSAL.mostProducts);
const typical = (values: readonly (number | null)[]) =>
  values.length && values.every(value => value !== null) ? middle(values) : null;
const upTenth = (minutes: number) => (Math.ceil(minutes * 10 - 1e-6) / 10).toFixed(1);

function describe({ founder, pilot }: Subject): FounderAttention {
  const { complete, must, periods } = judge(pilot, PROPOSED_READING);
  const typicalWeek = typical(pilot.weeks.map(week => week.minutes));
  const because: string[] = [];
  let standing: FounderStanding;
  if (outside(founder)) {
    standing = 'outside the proposal';
    because.push(`${founder.products} products`);
  } else if (!pilot.consented) {
    standing = 'no consent';
    because.push(founder.consent.status === 'not-asked' ? 'consent never asked' : `consent ${founder.consent.status}`);
  } else {
    if (founder.products === null) because.push('number of products not recorded');
    if (!pilot.weeks.length) because.push('pilot weeks not started');
    for (const { week, missing } of pilot.weeks) {
      const parts = missing.filter(part => part !== 'interventions').map(part => PART_NAMES[part]);
      if (parts.length) because.push(`week of ${week}: ${parts.join(', ')}`);
    }
    standing = !complete || founder.products === null ? 'missing evidence' : must ? 'met' : 'not met';
    if (standing === 'not met') {
      if (typicalWeek! > ATTENTION_PROPOSAL.minutesPerWeek) because.push(`${upTenth(typicalWeek!)} minutes in a typical week`);
      periods.forEach(({ verified }, index) => {
        const first = index * ATTENTION_PROPOSAL.weeksPerImprovement + 1;
        if (!verified) because.push(`no verified improvement in weeks ${first} to ${first + ATTENTION_PROPOSAL.weeksPerImprovement - 1}`);
      });
    }
  }
  return {
    founder: founder.founder, products: founder.products, standing, because, typicalWeek, weeks: pilot.weeks,
    verified: periods.map(period => period.complete ? period.verified : null),
    unverifiedResults: pilot.results.filter(row => row.work === 'notice' && !improved(row)).length,
  };
}

interface AttentionBaseline {
  /** `cut` is the whole percent less time than before, negative for more time,
   * and null with the reason when the founder has no usable comparison. */
  founders: { founder: string; before: number | null; during: number | null; cut: number | null; because: string | null }[];
  /** Founders already within the proposed minutes before Notice. */
  alreadyWithin: { founders: number; of: number };
  /** Every founder in the proposal, including those with no usable comparison. */
  of: number;
  alternative: { cut: number; founders: number; statement: string } | null;
  reason: string;
}

/** Compares each founder with their own weeks before Notice. The suggested cut
 * is one that enough founders reached for its lower limit to clear the proposed
 * share, counting a founder without a usable comparison as not reaching it. */
function compareWithBaseline(records: AttentionRecords, subjects: readonly Subject[]): AttentionBaseline {
  const founders = subjects.map(({ founder, pilot }) => {
    // Notice isn't in use yet, so time in Notice is not a missing part here.
    const baseline = observe(records, founder, founder.baselineStart, records.baselineWeeks, ['outside-time']);
    const usedNotice = baseline.weeks.some(week => week.recordedMinutes > 0);
    const known = (seen: Observation) => seen.weeks.every(week => !week.missing.includes('results'))
      ? typical(seen.weeks.map(week => week.allMinutes)) : null;
    const before = usedNotice ? null : known(baseline), during = known(pilot);
    const rate = (results: readonly Improvement[], weeks: number) => results.filter(row => improved(row)).length / weeks;
    const now = rate(pilot.results, records.pilotWeeks);
    const because = !pilot.consented ? 'no consent' : usedNotice ? 'Notice was used during the baseline'
      : before === null ? 'baseline missing' : during === null ? 'pilot weeks missing' : before === 0 ? 'no time to save before Notice'
        : now === 0 ? 'no verified improvement' : now < rate(baseline.results, records.baselineWeeks) ? 'fewer verified improvements than before' : null;
    return { founder: founder.founder, before, during, because,
      cut: because === null ? Math.floor((1 - during! / before!) * 100 + 1e-9) : null };
  });
  const measured = founders.filter(row => row.before !== null);
  const result = {
    founders, of: founders.length, alternative: null,
    alreadyWithin: { founders: measured.filter(row => row.before! <= ATTENTION_PROPOSAL.minutesPerWeek).length, of: measured.length },
  };
  if (!measured.length) return { ...result, reason: 'No complete baseline is in the records, so no alternative is suggested.' };
  const enough = decidingCounts(founders.length).supportedFrom;
  const cuts = founders.flatMap(row => row.cut === null ? [] : [row.cut]).sort((a, b) => b - a);
  const cut = enough === null || cuts.length < enough ? null : cuts[enough - 1]!;
  if (cut === null || cut < 1) {
    return { ...result, reason: enough === null ? `A baseline from this few founders (${founders.length}) can't support any alternative.`
      : `${cuts.filter(value => value > 0).length} of ${founders.length} founders are known to have spent less time than before with no fewer verified improvements. An alternative needs ${enough}.` };
  }
  const statement = `At least ${ATTENTION_PROPOSAL.founders * 100}% of founders spend ${cut}% less time on improvement work in a typical week than before Notice, `
    + 'with at least one verified improvement and no fewer than before.';
  return { ...result, alternative: { cut, founders: cuts.filter(value => value >= cut).length, statement },
    reason: 'It comes from these founders, so test it on others before agreeing to it. A before-and-after comparison does not show that Notice caused the change.' };
}

type Row = AttentionRecords[Exclude<keyof AttentionRecords, 'schemaVersion' | 'asOf' | 'baselineWeeks' | 'pilotWeeks' | 'founders'>][number];
function startOf(row: Row, founder: Founder): number {
  if ('from' in row) return Date.parse(row.from);
  if ('activity' in row) return Math.min(...row.activity.map(at => Date.parse(at)));
  if ('at' in row) return Date.parse(row.at);
  return dayStart('week' in row ? row.week : row.on, founder.timeZone);
}

/** Why a record was left out, or null when it falls in a measured week. */
function leftOut(records: AttentionRecords, founder: Founder, row: Row): 'consent' | 'weeks' | null {
  const at = startOf(row, founder), { consent } = founder;
  if (consent.status !== 'given' || at < dayStart(consent.on, founder.timeZone)) return 'consent';
  const during = (first: string | null, weeks: number) => first !== null && at >= dayStart(first, founder.timeZone)
    && at < dayStart(calendarOffset(first, weeks * 7), founder.timeZone);
  return during(founder.baselineStart, records.baselineWeeks) || during(founder.pilotStart, records.pilotWeeks) ? null : 'weeks';
}

/** Reads and judges one file of records. It has no clock: the file says when it
 * was gathered, so the same file always gives the same report. */
export function evaluateAttention(value: unknown) {
  const given = readAttentionRecords(value);
  const byCode = new Map(given.founders.map(founder => [founder.founder, founder]));
  const placed = (row: Row) => leftOut(given, byCode.get(row.founder)!, row);
  // Drop every row without consent first, so no figure below can use one.
  const allowed = <T extends Row>(rows: readonly T[]) => rows.filter(row => placed(row) !== 'consent');
  const records: AttentionRecords = {
    ...given, coverage: allowed(given.coverage), sessions: allowed(given.sessions),
    interventions: allowed(given.interventions), improvements: allowed(given.improvements),
  };
  const all = ({ coverage, sessions, interventions, improvements }: AttentionRecords): Row[] =>
    [...coverage, ...sessions, ...interventions, ...improvements];
  const rows = all(records);
  const subjects = records.founders.map((founder): Subject => ({ founder, pilot: observe(records, founder, founder.pilotStart, records.pilotWeeks) }));
  const pilot = subjects.filter(({ founder }) => founder.evidence === 'pilot');
  const inside = pilot.filter(({ founder }) => !outside(founder));
  const minutes = (evidence: Founder['evidence'], work: Session['work']) => sum(records.founders.map(({ founder }) => minutesWithin(
    records.sessions.filter(row => row.founder === founder && row.evidence === evidence && row.work === work).flatMap(activeSpans), -Infinity, Infinity)));
  return {
    proposal: ATTENTION_PROPOSAL,
    ...tally(inside, PROPOSED_READING),
    denominator: { enrolled: pilot.length, outside: pilot.length - inside.length, inside: inside.length },
    founders: pilot.map(describe),
    /** Other ways to read the proposal's words. They never change the answer above. */
    otherReadings: [
      { reading: `At most ${ATTENTION_PROPOSAL.minutesPerWeek} minutes in every week, not only in a typical one`, ...tally(inside, { week: 'every', basis: ['comparison'] }) },
      { reading: 'A confirmed before-and-after check also counts as verified', ...tally(inside, { week: 'typical', basis: ['comparison', 'before-after'] }) },
    ],
    baseline: compareWithBaseline(records, inside),
    /** Timings from rehearsals. They never enter a count above. */
    rehearsal: {
      records: rows.filter(row => row.evidence === 'rehearsal').length,
      minutes: minutes('rehearsal', 'notice'),
      founders: subjects.filter(({ founder }) => founder.evidence === 'rehearsal').map(describe)
        .map(({ founder, typicalWeek, verified }) => ({ founder, typicalWeek, verified })),
    },
    leftOut: {
      /** Dated before consent or without it. They must be deleted from the file. */
      withoutConsent: all(given).length - rows.length,
      outsideMeasuredWeeks: rows.filter(row => row.evidence === 'pilot' && placed(row) === 'weeks').length,
      studyMinutes: minutes('pilot', 'study'),
    },
  };
}
