#!/usr/bin/env node
// Collect one asset's DataForSEO families now, instead of waiting for
// Monday — or its PostHog families, `--families 'posthog-*'`, with an optional
// fixed `--start/--end` window — or past days of the two GA4 visitor reports.
//
// The Monday `45 12 * * 1` cron sweeps the whole portfolio, so firing it early
// to baseline one asset re-bills every asset. This lane asks for the one
// asset, through `POST /api/signal-collect`.
//
// It does not open the store, and it does not collect anything itself. Every
// decision — which families the asset is due, the $0.25-per-family reserve
// against the monthly cap, the retry budget, the archive and manifest write —
// belongs to the ingest's collector, the same one the cron runs. This script
// carries the operator's request to the loopback door and reports what came back
// (scripts/ingest-door.mjs has the one-runtime rule this obeys).
//
// It spends money. Every provider call is metered, so the summary below states
// what was attempted, what landed and what it cost, in the same six decimals the
// manifest row stores. A run with any failed family exits non-zero.

import {
  DEFAULT_DOOR,
  doorRequest,
  doorUrl,
  localDoorFetch,
  operatorToken,
} from './ingest-door.mjs';
import { POSTHOG_FAMILIES as CONTRACT_POSTHOG_FAMILIES } from '../packages/contract/src/posthog-families.mjs';
import {
  DATAFORSEO_AI_MODE_REPORT,
  DATAFORSEO_BASE_REPORTS,
  DATAFORSEO_PANEL_REPORT,
  DATAFORSEO_PERIODIC_REPORTS,
  GA4_PAST_DAYS_MAX,
  GA4_VISITOR_REPORTS,
  isGa4VisitorReport,
  pastDaysRefusal,
} from '../packages/contract/src/signal-families.mjs';
import { invokedDirectly } from './invoked-directly.mjs';

/** The collector's families, for `--help` and for catching a typo before it
 * becomes a 422. The ingest validates against its own registry
 * (`DATAFORSEO_REPORTS`, pinned to these lists by its tests). */
const KNOWN_FAMILIES = [...DATAFORSEO_BASE_REPORTS, ...DATAFORSEO_PERIODIC_REPORTS, DATAFORSEO_PANEL_REPORT, DATAFORSEO_AI_MODE_REPORT];

/** PostHog's families, named `posthog-<family>`; `posthog-*` asks for every
 * one. Read from the contract's own list rather than copied, so a family the
 * ingest collects is never refused here first. */
const POSTHOG_FAMILIES = CONTRACT_POSTHOG_FAMILIES.map((family) => `posthog-${family}`);
const POSTHOG_ALL = 'posthog-*';

function isPosthog(family) {
  return family === 'posthog' || family === POSTHOG_ALL || family.startsWith('posthog-');
}

function usage() {
  console.log(`Usage:
  pnpm signals:collect -- --asset example.com [--families serp-panel]
  pnpm signals:collect -- --asset example.com --families 'posthog-*' [--start 2026-09-08 --end 2026-09-22]
  pnpm signals:collect -- --asset example.com --families ${GA4_VISITOR_REPORTS.join(',')} --start 2026-09-08 --end 2026-09-22

Collect one asset's DataForSEO families now, on the day it needs a baseline,
instead of waiting for the Monday 12:45 UTC sweep. Every call is metered.

Or collect its PostHog product analytics families now, instead of waiting for
the daily 12:30 UTC archive. PostHog charges nothing per query, but its hourly
query allowance applies; a refusal stops the run and names what was skipped.

Or collect past days of the two GA4 visitor reports. Days already saved are not
read again, so the same command can be run again until no day is missing.

Options:
  --asset <id>          required asset id (must be launched and have a domain)
  --families <a,b>      only these families; repeatable and comma-separated.
                        Default: every DataForSEO family the asset is due,
                        except ${DATAFORSEO_AI_MODE_REPORT}, which is collected only when named.
                        DataForSEO: ${KNOWN_FAMILIES.join(', ')}
                        PostHog: ${POSTHOG_ALL} or posthog (every one), or ${POSTHOG_FAMILIES.join(', ')}
                        Quote ${POSTHOG_ALL} in zsh, or it is read as a file pattern.
                        GA4 past days: ${GA4_VISITOR_REPORTS.join(', ')}
  --start <YYYY-MM-DD>  The first and last day, both included. GA4 needs both, for at
  --end <YYYY-MM-DD>    most ${GA4_PAST_DAYS_MAX} finished days. PostHog takes both or neither, for at most
                        28 days in its project's timezone. Default: each family's own
                        trailing window.
  --door <url>          local ingest base url (default ${DEFAULT_DOOR})

Notes:
  · The tracked SERP panel is ONE provider call per tracked query PER DEVICE
    (phone and desktop), so a panel collection takes a few minutes. Narrow with
    --families to pay for the one thing you came for.
  · Same-day multi-call reruns reuse every successful paid call and purchase
    only missing or failed calls. A new report day starts a fresh collection.
    Identical completed content is stored as 'unchanged'.
  · Notice must be running (\`pnpm os:start\`) — this reaches the store through it.
`);
}

export function parseArgs(argv, { now = Date.now } = {}) {
  let asset = null;
  const families = [];
  let door = DEFAULT_DOOR;
  let start = null;
  let end = null;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--') continue;
    if (arg === '--help' || arg === '-h') {
      usage();
      process.exit(0);
    }
    const value = argv[index + 1];
    if (!value) throw new Error(`${arg} needs a value.`);
    if (arg === '--asset') asset = value;
    else if (arg === '--families') {
      for (const family of value.split(',')) {
        const trimmed = family.trim();
        if (trimmed !== '') families.push(trimmed);
      }
    } else if (arg === '--door') door = value;
    else if (arg === '--start') start = value;
    else if (arg === '--end') end = value;
    else throw new Error(`Unknown option: ${arg}`);
    index++;
  }
  if (!asset || !/^[a-z0-9.-]+$/.test(asset)) {
    throw new Error('--asset is required and must be an asset id such as example.com.');
  }
  // Checked here so a typo costs a sentence rather than a round trip — but the
  // ingest checks it again against the list that actually drives the sweep.
  const known = [...KNOWN_FAMILIES, 'posthog', POSTHOG_ALL, ...POSTHOG_FAMILIES, ...GA4_VISITOR_REPORTS];
  const unknown = families.filter((family) => !known.includes(family));
  if (unknown.length > 0) {
    throw new Error(
      `Unknown report ${unknown.length === 1 ? 'family' : 'families'}: ${unknown.join(', ')}. ` +
        `One of: ${known.join(', ')}.`,
    );
  }
  const repeated = families.filter((family, index) => families.indexOf(family) !== index);
  if (repeated.length > 0) {
    throw new Error(`--families repeats ${repeated[0]}; each family is collected once.`);
  }
  const posthog = families.filter(isPosthog);
  const visitors = families.filter(isGa4VisitorReport);
  if (posthog.length > 0 && posthog.length !== families.length || visitors.length > 0 && visitors.length !== families.length) {
    throw new Error('--families mixes providers; collect one provider per run.');
  }
  if ((posthog.includes(POSTHOG_ALL) || posthog.includes('posthog')) && families.length > 1) {
    throw new Error(`${POSTHOG_ALL} already names every PostHog family; name it alone.`);
  }
  if ((start === null) !== (end === null)) {
    throw new Error('--start and --end are given together.');
  }
  if (visitors.length > 0) {
    if (start === null) throw new Error(`Name the past days with --start and --end; ${visitors.join(' and ')} already run every day.`);
    const refusal = pastDaysRefusal(start, end, now());
    if (refusal !== null) throw new Error(refusal);
  } else if (start !== null) {
    if (posthog.length === 0) throw new Error(`--start/--end apply to PostHog families (posthog-*) and ${GA4_VISITOR_REPORTS.join(', ')} only.`);
    for (const [flag, date] of [['--start', start], ['--end', end]]) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`${flag} must be a YYYY-MM-DD date.`);
    }
    if (start > end) throw new Error('--start must not be after --end.');
  }
  return {
    asset,
    families: families.length > 0 ? families : null,
    door,
    ...(start !== null ? { start, end } : {}),
  };
}

/** The arguments the customer profile accepts: past days of the visitor reports.
 * Every other report is collected by its own schedule there. */
export function pastDaysJobArgs(argv, options) {
  const args = collectJobArgs(argv, options);
  if (!parseArgs(args, options).families?.every(isGa4VisitorReport)) throw new Error('The customer profile collects past days of '
    + `${GA4_VISITOR_REPORTS.join(' and ')} only.`);
  return args;
}

/** What `pnpm os:collect` says when its arguments are refused. */
export const COLLECT_JOB_USAGE = 'Name the asset, and the families if not every one it is due: '
  + 'pnpm os:collect -- --asset example.com --families posthog-inp-targets';

/**
 * The arguments `pnpm os:collect` passes to this command inside the app
 * container, checked before Docker is asked anything and again in the
 * container: this command's own, checked by the same rules, without `--door`,
 * because in the container the door is always the runner's own.
 */
export function collectJobArgs(argv, options) {
  const args = argv.filter((arg) => arg !== '--');
  if (args.length === 0 || args.some((arg) => ['--door', '--help', '-h'].includes(arg))) throw new Error(COLLECT_JOB_USAGE);
  parseArgs(args, options);
  return args;
}

/**
 * Ask the running OS to collect one property now.
 *
 * `post` is injectable so the lane is testable without a running OS — and so a
 * test can never fire a real, billed collection at the operator's live door.
 */
export async function collectSignals({
  asset,
  families = null,
  start = null,
  end = null,
  door = DEFAULT_DOOR,
  post = localDoorFetch,
  token = null,
}) {
  const request = { asset };
  if (families) request.families = families;
  if (start !== null && end !== null) Object.assign(request, { start, end });
  const response = await doorRequest(post, doorUrl(door, 'api/signal-collect', {}), {
    token: token ?? (await operatorToken()),
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(request),
  });
  const body = await response.json();
  return {
    asset: body?.asset ?? asset,
    families: body?.families ?? families ?? [],
    attempted: body?.attempted ?? 0,
    succeeded: body?.succeeded ?? 0,
    unchanged: body?.unchanged ?? 0,
    failed: body?.failed ?? 0,
    costUsd: body?.costUsd ?? 0,
    retried: body?.retried ?? [],
    outcomes: body?.outcomes ?? [],
    // PostHog only: what the run did not ask for, and why, and the budget
    // PostHog reported. Absent on a DataForSEO run.
    skipped: body?.skipped ?? [],
    budgetStopped: body?.budgetStopped ?? false,
    budgetRemainingBytes: body?.budgetRemainingBytes ?? null,
  };
}

/** One GA4 visitor report's past days, asked of whichever app is running. `ask`
 * sends one request and answers its JSON; the days already saved are skipped
 * there, so running it again is safe. */
export async function collectPastDays({ asset, families, start, end }, { ask, out = console.log }) {
  let missing = 0;
  for (const report of families) {
    const result = await ask({ asset, families: [report], start, end });
    out(summarizePastDays(result));
    missing += result.missing.length;
  }
  out(missing > 0 ? 'Run the same command again to collect only the missing days.' : 'The panel shows these days after its next build.');
  return missing;
}

const STOPPED = Object.freeze({
  time: 'The time for one report ran out',
  allowance: 'The Google allowance for this property is low. Try again in an hour',
  'sign-in': 'Google refused the saved sign-in. Reconnect Google on the Integrations page',
  connection: 'The connection to Google failed',
  refused: 'Google refused several days in a row',
});

export function summarizePastDays(result) {
  const lines = [`${result.report} for ${result.asset}, ${result.start} to ${result.end}: ${result.collected} collected, `
    + `${result.alreadySaved} already saved, ${result.missing.length} missing.`];
  if (result.missing.length > 0) lines.push(`  Missing: ${result.missing.join(', ')}`);
  const why = STOPPED[result.stopped];
  if (why) lines.push(`  ${why}${result.code ? ` (${result.code})` : ''}.`);
  else if (result.code) lines.push(`  Google's last refusal: ${result.code}.`);
  return lines.join('\n');
}

/** Ask the self-hosted app's own door for one report's past days. */
async function askDoor(door, body) {
  const response = await doorRequest(localDoorFetch, doorUrl(door, 'api/signal-collect', {}), {
    token: await operatorToken(), method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return response.json();
}

/** Six decimals, the same precision `archive_runs.cost_usd` and the
 * completion log carry, so the operator's three accounts of one run agree. */
function usd(value) {
  return `$${Number(value).toFixed(6)}`;
}

/** What landed, family by family, and what it cost. A failed family names its
 * error code, because that is the word the manifest row stores and the one the
 * Tower will show. */
export function summarize(result) {
  const lines = [
    `${result.asset}: ${result.attempted} attempted, ${result.succeeded} collected, ` +
      `${result.unchanged} unchanged, ${result.failed} failed. Billed ${usd(result.costUsd)}.`,
  ];
  for (const outcome of result.outcomes) {
    const detail =
      outcome.status === 'error'
        ? outcome.errorCode
        : `${outcome.providerRows} rows`;
    lines.push(
      `  ${outcome.report.padEnd(20)} ${String(outcome.status).padEnd(9)} ` +
        `${String(detail).padEnd(24)} ${usd(outcome.costUsd)}` +
        (outcome.retries > 0 ? ` (${outcome.retries} retried)` : ''),
    );
  }
  for (const skip of result.skipped ?? []) {
    lines.push(`  ${String(skip.report ?? 'every family').padEnd(20)} skipped   ${skip.reason}: ${skip.detail}`);
  }
  if (result.budgetStopped) {
    lines.push('PostHog refused a query within its hourly allowance, so the run stopped; the skipped families above can be collected again later.');
  }
  if (result.failed > 0) {
    lines.push(
      'A failed family wrote an attempt row and is visible to the lane evidence; ' +
        're-running collects it again and re-bills what succeeds.',
    );
  }
  return lines.join('\n');
}

/** Whether everything asked for landed. */
async function run(options) {
  if (options.families?.some(isGa4VisitorReport)) {
    return await collectPastDays(options, { ask: (body) => askDoor(options.door, body) }) === 0;
  }
  const posthog = options.families?.some(isPosthog) === true;
  console.log(
    posthog
      ? `Collecting ${options.families.join(', ')} for ${options.asset}` +
          `${options.start ? ` over ${options.start}..${options.end}` : ''} from PostHog. ` +
          'No cost per query; PostHog’s hourly query allowance applies.'
      : `Collecting ${options.families ? options.families.join(', ') : 'every due family'} ` +
          `for ${options.asset}. Every call is metered; a tracked panel is one call per ` +
          'query and takes a couple of minutes.',
  );
  const result = await collectSignals(options);
  console.log(summarize(result));
  return result.failed === 0;
}

const isEntrypoint = invokedDirectly(process.argv[1], import.meta.url);
if (isEntrypoint) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (!await run(options)) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    usage();
    process.exitCode = 1;
  }
}
