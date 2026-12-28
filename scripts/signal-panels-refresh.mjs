#!/usr/bin/env node
// signal-panels-refresh.mjs — keep every rostered asset's panel dir current.
//
// This is the lane that turns `.local/signal-dumps/reports/<asset>/` from
// "whatever the operator last pulled by hand" into a STANDING source an asset
// repo can read without touching a provider API (docs/20-signal-panels.md).
//
// One pass per asset reads the stored reports through the ingest door, where
// the report store keeps them compressed, publishes their Parquet history, then
// analyzes one pinned generation in a bounded child. Reports, daily trend and
// source freshness become visible in one atomic publication, followed by the
// compact advisory snapshot in Tower. No provider APIs or database credentials
// are used here.
//
// `.local/signal-dumps/downloads/<asset>/` holds only `manifest.json`, the
// record of the reports the panel is made from. An earlier version kept a plain
// copy of each report beside it; removePlainCopies deletes those after a pass.
//
// Run by hand:  pnpm signals:refresh
//               pnpm signals:refresh -- --asset example.com
// Run by the runner: scripts/runner/config.mjs CONFIG.panelRefreshCron.

import { invokedDirectly } from './invoked-directly.mjs';
import { applyProductDataAvailability, productDataRows } from './product-data-pack.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ARCHIVE_MARKS, holdLock, publishSignalHistory, readCurrentGeneration } from './signal-history.mjs';
import { DEFAULT_LIMITS, analyzeSignalHistory, storedSearchMarket } from './signal-history-analyze.mjs';
import { PANEL_FRESHNESS_FILE, PANEL_HISTORY_ROOT, PANEL_REPORTS_DIRECTORY, PANEL_REPORTS_ROOT, panelReportPath } from './signal-panel-paths.mts';
import { publishExecutiveSnapshot } from './signal-insights-publish.mjs';
import { DEFAULT_DOOR, doorUrl, operatorToken } from './ingest-door.mjs';
import { readConfigSnapshot } from './config-store-client.mts';
import { BING_AI_INTEGRATION, BING_AI_REPORTS } from '../packages/contract/src/signal-families.mts';
import { archiveComparisonEvidence, comparablePeriodStability, parseArchive, reportDayKey } from './signal-archive.mjs';
import { archivePath, mergeManifest, writeDownloadsManifest } from './signal-downloads.mjs';
import { readJsonFile } from './json-file.mjs';
import { DEFAULT_TOWER_ORIGIN } from './dev-secrets.mts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROSTER_DOCUMENT = 'config/signal-panels.json';
const DOWNLOADS_ROOT = path.join(REPO_ROOT, '.local', 'signal-dumps', 'downloads');

// The door address and the operator bearer are shared with the other signal
// lanes (scripts/ingest-door.mjs) so all three reach the store the same way.
export { DEFAULT_DOOR };

/** Application defaults for omitted refresh fields. The scheduled entry point
 * requires an acknowledged stored roster before selecting any assets. */
export const REFRESH_DEFAULTS = {
  windowDays: 35,
  freshnessMaxAgeDays: 7,
};

/** The trend CSV's header — the one file in the panel dir that can be summed. */
export const TREND_COLUMNS = ['date', 'integration', 'metric', 'value', 'provisional'];
export const TREND_FILE = 'signal-trend-daily.csv';
/** Page speed from the store's daily readings, not from an archive: one row per
 * day, site or page, and device. */
export const PAGE_SPEED_COLUMNS = ['report_date', 'scope', 'url', 'device', 'lcp_p75', 'inp_p75', 'cls_p75', 'state', 'period_start', 'period_end'];
export const PAGE_SPEED_FILE = 'crux-page-speed.csv';
const PAGE_SPEED_FAMILY = Object.freeze({ integration: 'crux', report: 'page-speed' });
export const FRESHNESS_FILE = PANEL_FRESHNESS_FILE;
const STABILITY_ARCHIVES = 64;
const STABILITY_ARCHIVE_BYTES = 8 * 1024 * 1024;
const TRACKED_SEARCH_FAMILY = 'dataforseo-serp-panel';
/** How long into a pass old plain copies are still checked. The runner ends a
 * pass after 15 minutes (runner/panel-refresh.mjs); what is left waits for the
 * next pass. */
const COPIES_STOP_MS = 10 * 60_000;

/**
 * The report families no cron produces: the Bing AI Performance exports, which
 * an operator drops by hand. They share an integration id with the
 * API-collected families, so a per-integration freshness reading would let the
 * nightly `bing-webmaster` collection vouch for an export months old; they are
 * measured on their own.
 */
export const UNCOLLECTED_FAMILIES = BING_AI_REPORTS.map((report) => ({ integration: BING_AI_INTEGRATION, report }));

function reportFamily(integration, report) {
  return integration === 'ga4' && report.startsWith('journeys-') ? 'journeys' : report;
}

function isUncollected(integration, report) {
  return UNCOLLECTED_FAMILIES.some(
    (family) => family.integration === integration && family.report === report,
  );
}

/** The health check that watches each collected archive, by the integration
 * whose archives it watches: the `lanes` of each archive monitor in
 * packages/contract/src/integration-health.ts, which a test holds this to. */
export const ARCHIVE_MONITORS = Object.freeze({
  'ga4-archive': 'ga4',
  'gsc-archive': 'gsc',
  'bing-archive': 'bing-webmaster',
  'dataforseo-research': 'dataforseo',
  'clarity-export': 'clarity',
  'posthog-archive': 'posthog',
});
/** The family an integration-health item reports on, or null for one no panel
 * family comes from. The page-speed job has one item per site. */
function watchedFamily(item) {
  if (item?.capability === 'crux-daily') return PAGE_SPEED_FAMILY;
  const integration = ARCHIVE_MONITORS[item?.capability];
  return integration && typeof item.report === 'string' ? { integration, report: reportFamily(integration, item.report) } : null;
}
/** How many failed report days a family lists, newest first. */
const FAILED_DAYS_LISTED = 7;

/**
 * The installation's collection health as the Tower's Integrations page reads
 * it (`GET /api/integrations/health`): one item per report family and day,
 * with its state and the reason it failed. Read once per pass. A read that
 * fails or answers without monitoring is recorded as unavailable, and the
 * panel still publishes: health is about collection, not the panel's data.
 */
export async function readCollectionHealth({ tower = DEFAULT_TOWER_ORIGIN, fetchImpl = fetch, now = () => new Date().toISOString() } = {}) {
  const readAt = now();
  try {
    const response = await fetchImpl(`${tower}/api/integrations/health`, { signal: AbortSignal.timeout(120_000) });
    const body = await response.json();
    if (!response.ok || body?.available !== true || !Array.isArray(body.items)) return { readAt, available: false };
    return { readAt, available: true, items: body.items };
  } catch {
    return { readAt, available: false };
  }
}

/**
 * Each report family's collection state for one site, keyed
 * `<integration>/<report>`: the state of its newest report day (an item with
 * no day stands for the family's newest attempt), the last success, and the
 * days that are failing now. The journeys family holds one report per saved
 * journey, each collected on its own, so it is failing while any of them is,
 * and each failing day names its journey. `withoutCounts` is how many reports
 * were collected with no complete counts in the answer.
 */
export function familyCollection(asset, items) {
  const byFamily = new Map();
  for (const item of items) {
    const watched = item?.asset === asset ? watchedFamily(item) : null;
    if (watched === null) continue;
    const key = `${watched.integration}/${watched.report}`;
    if (!byFamily.has(key)) byFamily.set(key, []);
    byFamily.get(key).push(item);
  }
  const newestFirst = (left, right) => (right.reportDate ?? '9999-99-99').localeCompare(left.reportDate ?? '9999-99-99')
    || (right.lastSuccessAt ?? '').localeCompare(left.lastSuccessAt ?? '');
  const collection = new Map();
  for (const [key, family] of byFamily) {
    const newest = [...Map.groupBy([...family].sort(newestFirst), (item) => item.report).values()].map(([first]) => first);
    const latest = newest.find((item) => item.state === 'failing') ?? newest[0];
    const grouped = (item) => typeof item.report === 'string' && watchedFamily(item).report !== item.report;
    const withoutCounts = family.reduce((total, item) => total + (item.withoutCounts ?? 0), 0);
    collection.set(key, {
      state: latest.state,
      reportDate: latest.reportDate ?? null,
      failure: latest.failure ?? null,
      code: latest.code ?? null,
      lastSuccessAt: family.map((item) => item.lastSuccessAt).filter(Boolean).sort().at(-1) ?? null,
      failing: family.filter((item) => item.state === 'failing').sort(newestFirst).slice(0, FAILED_DAYS_LISTED)
        .map((item) => ({ ...(grouped(item) ? { report: item.report } : {}), reportDate: item.reportDate ?? null, failure: item.failure ?? null, code: item.code ?? null })),
      ...(withoutCounts > 0 ? { withoutCounts } : {}),
    });
  }
  return collection;
}

function usage() {
  console.log(`Usage:
  pnpm signals:refresh [options]

Options:
  --asset <id>       refresh one asset instead of every enabled one
  --all              include roster entries marked enabled:false
  --no-publish       refresh local files only; leave Tower advice unchanged
  --window-days <n>  override the roster's archive window
  --door <url>       ingest base url (default ${DEFAULT_DOOR})
  --out <directory>  completed panel root (default ${PANEL_REPORTS_DIRECTORY})
  --in <directory>   root of the report records (default .local/signal-dumps/downloads)
  --history <dir>    Parquet root (default .local/signal-dumps/history)
  --memory-mb <n>    analysis child heap limit (default ${DEFAULT_LIMITS.memoryMb})
  --duckdb-memory-mb <n>  DuckDB memory limit (default ${DEFAULT_LIMITS.duckdbMemoryMb})
  --temp-disk-mb <n>  spill and staged report limit (default ${DEFAULT_LIMITS.tempDiskMb})
  --time-limit-seconds <n>  analysis wall-time limit (default ${DEFAULT_LIMITS.timeLimitSeconds})
`);
}

export function parseArgs(argv) {
  const options = {
    asset: null,
    all: false,
    publish: true,
    windowDays: null,
    door: DEFAULT_DOOR,
    analysisRoot: PANEL_REPORTS_ROOT,
    historyRoot: PANEL_HISTORY_ROOT,
    limits: {},
    downloadsRoot: DOWNLOADS_ROOT,
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--') continue;
    if (arg === '--help' || arg === '-h') {
      usage();
      process.exit(0);
    }
    if (arg === '--all') {
      options.all = true;
      continue;
    }
    if (arg === '--no-publish') {
      options.publish = false;
      continue;
    }
    const value = argv[index + 1];
    if (!value) throw new Error(`${arg} needs a value.`);
    if (arg === '--asset') options.asset = value;
    else if (arg === '--door') options.door = value;
    else if (arg === '--window-days') options.windowDays = Number(value);
    else if (arg === '--out') options.analysisRoot = path.resolve(REPO_ROOT, value);
    else if (arg === '--in') options.downloadsRoot = path.resolve(REPO_ROOT, value);
    else if (arg === '--history') options.historyRoot = path.resolve(REPO_ROOT, value);
    else if (arg === '--memory-mb') options.limits.memoryMb = Number(value);
    else if (arg === '--duckdb-memory-mb') options.limits.duckdbMemoryMb = Number(value);
    else if (arg === '--temp-disk-mb') options.limits.tempDiskMb = Number(value);
    else if (arg === '--time-limit-seconds') options.limits.timeLimitSeconds = Number(value);
    else throw new Error(`Unknown option: ${arg}`);
    index++;
  }
  if (options.asset !== null && !/^[a-z0-9.-]+$/.test(options.asset)) {
    throw new Error('--asset must be an asset id such as example.com.');
  }
  if (
    options.windowDays !== null &&
    (!Number.isFinite(options.windowDays) || options.windowDays < 1)
  ) {
    throw new Error('--window-days must be a positive number of days.');
  }
  if (Object.values(options.limits).some((value) => !Number.isInteger(value) || value < 1)) {
    throw new Error('Analysis limits must be whole numbers above zero.');
  }
  return options;
}

/**
 * The roster, as the refresh reads it.
 *
 * Normalizes optional fields. The entry point checks that its stored document
 * has a usable roster; a failed read must never authorize a stale file export.
 */
export function parseRoster(raw) {
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  const refresh = parsed && typeof parsed.refresh === 'object' ? parsed.refresh : {};
  const windowDays =
    Number.isFinite(refresh.windowDays) && refresh.windowDays >= 1
      ? Math.floor(refresh.windowDays)
      : REFRESH_DEFAULTS.windowDays;
  const freshnessMaxAgeDays =
    Number.isFinite(refresh.freshnessMaxAgeDays) && refresh.freshnessMaxAgeDays >= 1
      ? Math.floor(refresh.freshnessMaxAgeDays)
      : REFRESH_DEFAULTS.freshnessMaxAgeDays;

  const assets = [];
  const entries = parsed && typeof parsed.assets === 'object' && parsed.assets !== null
    ? Object.entries(parsed.assets)
    : [];
  for (const [asset, entry] of entries) {
    if (typeof asset !== 'string' || !/^[a-z0-9.-]+$/.test(asset)) continue;
    const enabled = entry !== null && typeof entry === 'object' && entry.enabled === true;
    const reason =
      entry !== null && typeof entry === 'object' && typeof entry.reason === 'string'
        ? entry.reason
        : null;
    assets.push({ asset, enabled, reason });
  }
  return { windowDays, freshnessMaxAgeDays, assets };
}

/** Which properties this invocation touches. `--asset` wins over the roster's
 * enabled flag: an operator naming a property means that property. */
export function selectAssets(roster, options) {
  if (options.asset !== null) {
    const known = roster.assets.find((entry) => entry.asset === options.asset);
    return [known ?? { asset: options.asset, enabled: true, reason: 'named-on-the-command-line' }];
  }
  if (options.all) return roster.assets;
  return roster.assets.filter((entry) => entry.enabled);
}

export { archivePath, mergeManifest } from './signal-downloads.mjs';

/** RFC 4180 enough for the values this CSV carries (dates, ids, numbers). */
function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/**
 * The daily site-level series, long-form.
 *
 * One row per (date, integration, metric) so Bing's clicks never land in the
 * same column as GSC's — the two count different things and a wide table invites
 * summing them. `provisional` is carried rather than filtered: a provider that
 * has not finished reporting a day is a real observation that may be revised,
 * and hiding those rows would render the last day or two as a cliff.
 */
export function trendCsv(rows) {
  const lines = [TREND_COLUMNS.join(',')];
  for (const row of rows) {
    lines.push(
      [row.date, row.integration, row.metric, row.value, row.provisional]
        .map(csvCell)
        .join(','),
    );
  }
  return `${lines.join('\n')}\n`;
}

/** The page-speed readings as the store gives them. An empty figure is a value
 * CrUX did not give; `state` says why where a row has none at all. */
export function pageSpeedCsv(rows) {
  const lines = [PAGE_SPEED_COLUMNS.join(',')];
  for (const row of rows) {
    lines.push([row.reportDate, row.scope, row.url, row.device, row.lcpP75, row.inpP75, row.clsP75, row.state, row.periodStart, row.periodEnd]
      .map(csvCell).join(','));
  }
  return `${lines.join('\n')}\n`;
}

/** Whole days between two YYYY-MM-DD dates. */
export function dayAge(reportDate, nowIso) {
  const then = Date.parse(`${reportDate}T00:00:00.000Z`);
  const now = Date.parse(`${nowIso.slice(0, 10)}T00:00:00.000Z`);
  if (!Number.isFinite(then) || !Number.isFinite(now)) return null;
  return Math.round((now - then) / 86_400_000);
}

/**
 * The panel's own answer to "can I trust this today?", written into the panel
 * dir on every pass: data no older than N days is a property of the data, not
 * of the cron, so a refresh that ran perfectly against a collector that
 * stopped a fortnight ago must still produce a panel that says so.
 *
 * Freshness is measured per integration, with one exception: a family with no
 * collector (`UNCOLLECTED_FAMILIES`) cannot be vouched for by the integration
 * it shares, so those families get their own source row, keyed
 * `<integration>/<report>`, aged from their own newest `report_date`, and are
 * excluded from the integration row. They do not drag the top-level `fresh`
 * down: there is no promised cadence to miss, and folding them in would leave
 * every panel permanently red. `sources[]` is a contract with whoever opens
 * the panel dir: collected entries carry `key` and `collected: true`, `fresh`
 * and `stale` mean the collected sources, and the hand-dropped families are a
 * separate `uncollected[]` list. Each collected source also lists its
 * families' own newest report days (`reports[]`), which the panel-review filer
 * (runner/panel-review.mjs) waits on.
 *
 * `families[]` is the per-family record the panel tools read
 * (scripts/panel-store.mts): each family's newest report day and, from the
 * pass's collection-health read, how its collection stood when the panel was
 * built. Ages are not stored there; a reader measures them when it reads.
 * Page speed is a family alone: `sources[]` are the integrations with archives.
 */
export function freshnessReport(input) {
  const { asset, manifest, maxAgeDays, refreshedAt, collection = null, pageSpeedDates = [] } = input;
  const newest = new Map();
  const newestUncollected = new Map();
  const newestReports = new Map();
  const keepNewer = (bucket, key, reportDate) => {
    const current = bucket.get(key);
    if (current === undefined || reportDate > current) bucket.set(key, reportDate);
  };
  for (const row of manifest) {
    if (isUncollected(row.integration, row.report)) {
      keepNewer(newestUncollected, `${row.integration}/${row.report}`, row.reportDate);
      continue;
    }
    if (row.integration === 'product-data' && row.report === 'metrics-collection') continue;
    keepNewer(newest, row.integration, row.reportDate);
    if (!newestReports.has(row.integration)) newestReports.set(row.integration, new Map());
    keepNewer(newestReports.get(row.integration), reportFamily(row.integration, row.report), row.reportDate);
  }

  const measure = (key, newestReportDate, extra) => {
    const ageDays = dayAge(newestReportDate, refreshedAt);
    return {
      key,
      ...extra,
      newestReportDate,
      ageDays,
      fresh: ageDays !== null && ageDays <= maxAgeDays,
    };
  };

  const sources = [...newest.entries()]
    .map(([integration, date]) => ({
      ...measure(integration, date, { integration, collected: true }),
      reports: [...newestReports.get(integration).entries()]
        .map(([report, newestReportDate]) => ({ report, newestReportDate }))
        .sort((a, b) => a.report.localeCompare(b.report)),
    }))
    .sort((a, b) => a.key.localeCompare(b.key));
  const uncollected = [...newestUncollected.entries()]
    .map(([key, date]) => {
      const [integration, report] = key.split('/');
      return measure(key, date, { integration, report, collected: false });
    })
    .sort((a, b) => a.key.localeCompare(b.key));

  // Every family the panel holds or collection expects: what the panel has of
  // it and, where health was read, how its collection stands. A family
  // collection expects that has no archive yet is listed with no report day.
  const health = collection?.available ? familyCollection(asset, collection.items) : new Map();
  const archived = new Map();
  for (const row of [...manifest, ...pageSpeedDates.map((reportDate) => ({ ...PAGE_SPEED_FAMILY, reportDate }))]) {
    const report = reportFamily(row.integration, row.report);
    const key = `${row.integration}/${report}`;
    const held = archived.get(key) ?? { integration: row.integration, report, newestReportDate: null, archives: 0 };
    held.archives += 1;
    if (held.newestReportDate === null || row.reportDate > held.newestReportDate) held.newestReportDate = row.reportDate;
    archived.set(key, held);
  }
  for (const key of health.keys()) {
    if (archived.has(key) || health.get(key).state === 'paused') continue;
    const [integration, report] = key.split('/');
    archived.set(key, { integration, report, newestReportDate: null, archives: 0 });
  }
  const families = [...archived.entries()].sort(([left], [right]) => left.localeCompare(right))
    .map(([key, held]) => ({
      family: `${held.integration}-${held.report}`,
      ...held,
      ...(held.integration === 'ga4' && held.report === 'content-groups' ? {
        notes: ['Only page views carrying content_group appear under a section. Landing pages remain unassigned until the initial page view includes it. Sessions can appear in multiple sections; do not sum sessions across sections.'],
      } : {}),
      role: isUncollected(held.integration, held.report) ? 'imported' : 'collected',
      collection: health.get(key) ?? null,
    }));

  return {
    asset,
    refreshedAt,
    maxAgeDays,
    // No source at all is NOT fresh. An empty panel dir and a collapsed one look
    // identical on disk, so the honest answer to "is this current?" with nothing
    // to measure is "no", never "yes, vacuously". A hand-dropped family alone
    // does not count as a source here: it says nothing about whether the
    // collectors are running, which is what this boolean answers.
    fresh: sources.length > 0 && sources.every((source) => source.fresh),
    sources,
    stale: sources.filter((source) => !source.fresh).map((source) => source.key),
    // The families nobody collects, each aged from its own newest export.
    uncollected,
    staleUncollected: uncollected.filter((source) => !source.fresh).map((source) => source.key),
    collection: { readAt: collection?.readAt ?? null, available: collection?.available === true },
    families,
  };
}

/** Availability is read from the newest stored product document, without contacting its asset. */
async function readLimitedArchive(downloadsRoot, asset, row, maxBytes, readArchive) {
  if (readArchive && typeof row.objectKey === 'string') {
    const bytes = await readArchive(row);
    return bytes.length > maxBytes ? null : bytes;
  }
  const handle = await fs.open(archivePath(downloadsRoot, asset, row), 'r');
  try {
    const bytes = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < bytes.length) {
      const chunk = await handle.read(bytes, length, bytes.length - length, null);
      if (!chunk.bytesRead) break;
      length += chunk.bytesRead;
    }
    return length > maxBytes ? null : bytes.subarray(0, length);
  } finally { await handle.close(); }
}

export async function localProductDataAvailability(downloadsRoot, asset, manifest, report = 'metrics-availability', readArchive) {
  const matching = manifest.filter(row => row.integration === 'product-data' && row.report === report);
  const stamp = row => /\/(\d{8}T\d{9}Z)-[a-f0-9]{16}\.json\.gz$/.exec(row.objectKey ?? '')?.[1] ?? null;
  const legacy = matching.filter(row => stamp(row) === null);
  if (legacy.length > 128) throw new Error('Product availability archives lack collection ordering; refresh their manifest before reading more than 128 legacy reports');
  const latestKeyed = matching.filter(row => stamp(row) !== null).sort((a, b) => stamp(b).localeCompare(stamp(a)))[0];
  const candidates = latestKeyed ? [...legacy, latestKeyed] : legacy;
  let newest = null;
  for (const candidate of candidates) {
    const bytes = await readLimitedArchive(downloadsRoot, asset, candidate, 16 * 1024, readArchive);
    if (!bytes) throw new Error('Product availability archive exceeds its limit');
    const archive = parseArchive(bytes.toString('utf8'), { asset, source: 'product availability' });
    if (archive.integration !== 'product-data' || archive.report !== report || archive.reportDate !== candidate.reportDate || !Number.isFinite(Date.parse(archive.collectedAt))) throw new Error('Product availability archive identity differs');
    if (!newest || Date.parse(archive.collectedAt) > Date.parse(newest.collectedAt)) newest = archive;
  }
  return newest ? productDataRows(newest).map(row => ({ ...row, collected_at: newest.collectedAt })) : [];
}

/** Bounded stored evidence only; unavailable archives remain unknown. */
export async function localStabilityReport(downloadsRoot, asset, manifest, readArchive) {
  const families = new Map();
  for (const row of mergeManifest([], manifest)) {
    const family = `${row.integration}-${reportFamily(row.integration, row.report)}`;
    if (!families.has(family)) families.set(family, []);
    const recent = families.get(family);
    recent.push(row);
    if (recent.length > 4) recent.shift();
  }
  let read = 0;
  const trackedSearchRosters = [];
  const assessments = new Map([...families.keys()].map((family) => [family, []]));
  // Every family's newest file, then every family's one before it, and so on:
  // past the limit each family loses its oldest comparison, and no family all
  // of its comparisons to the ones before it in the alphabet. The tracked
  // search family goes first, because its files also hold the request roster.
  const files = [...families].flatMap(([family, recent]) => recent.reverse().map((row, age) => ({ family, row, age })))
    .sort((a, b) => Number(b.family === TRACKED_SEARCH_FAMILY) - Number(a.family === TRACKED_SEARCH_FAMILY)
      || a.age - b.age || a.family.localeCompare(b.family));
  for (const { family, row } of files) {
    const readings = assessments.get(family);
    const unknown = { family, reportDate: row.reportDate, collectedAt: null, providerDates: [], comparisonKey: null, resultHash: null };
    if (read >= STABILITY_ARCHIVES) { readings.push(unknown); continue; }
    read++;
    let bytes;
    try {
      bytes = await readLimitedArchive(downloadsRoot, asset, row, STABILITY_ARCHIVE_BYTES, readArchive);
    } catch (error) {
      if (readArchive && typeof row.objectKey === 'string') throw error;
      readings.push(unknown);
      continue;
    }
    if (!bytes) { readings.push(unknown); continue; }
    try {
      const archive = parseArchive(bytes.toString('utf8'), { asset, source: 'local stability evidence' });
      if (archive.integration !== row.integration || archive.report !== row.report || archive.reportDate !== row.reportDate) {
        readings.push(unknown); continue;
      }
      if (family === TRACKED_SEARCH_FAMILY) {
        const requests = archivedSerpRequests(archive);
        if (requests !== null) trackedSearchRosters.push({ reportDate: archive.reportDate, requests });
      }
      readings.push(archiveComparisonEvidence(archive));
    } catch {
      readings.push(unknown);
    }
  }
  const assessed = [...assessments].map(([family, readings]) => ({ family, ...comparablePeriodStability(readings) }));
  return { schemaVersion: 1, asset, limits: { archives: STABILITY_ARCHIVES, archivesPerFamily: 4, archiveBytes: STABILITY_ARCHIVE_BYTES },
    archivesRead: read, families: assessed.sort((a, b) => a.family.localeCompare(b.family)), trackedSearchRosters };
}

/** Promoted SERP archives retain each call, including unanswered requests.
 * The request envelopes preserve the actual roster if settings change later. */
function archivedSerpRequests(archive) {
  if (!Array.isArray(archive.pages) || archive.pages.length === 0) return null;
  const requests = [];
  const seen = new Set();
  for (const page of archive.pages) {
    const { keyword, device } = page?.request?.body ?? {};
    const query = typeof keyword === 'string' ? keyword.trim() : '';
    if (!query || (device !== 'desktop' && device !== 'mobile')) return null;
    const identity = JSON.stringify([query, device]);
    if (seen.has(identity)) return null;
    seen.add(identity);
    const label = page?.request?.label;
    requests.push({ query, device, ...(typeof label === 'string' && label.trim() ? { label: label.trim() } : {}) });
  }
  return requests;
}

/** The report store answered that it holds no such report. */
class StoredReportMissing extends Error {}

/** Reads one stored report through the ingest door, as the bytes the history's
 * checksums are taken over: the JSON text and one line end. */
function storedReportReader({ get, door, token, asset }) {
  return async (row, objectKey = row.objectKey) => {
    const response = await get(
      doorUrl(door, 'api/panel-object', { key: objectKey }),
      { headers: { authorization: `Bearer ${token}` } },
    );
    if (!response.ok) {
      const message = `archive ${row.integration}/${row.report}/${row.reportDate} for ${asset} answered HTTP ${response.status}`;
      throw response.status === 404 ? new StoredReportMissing(message) : new Error(message);
    }
    const body = await response.text();
    // A body cut short would flatten into rows that read as real missing data.
    JSON.parse(body);
    return Buffer.from(body.endsWith('\n') ? body : `${body}\n`);
  };
}

/**
 * The plain copies in a site's folder: each recorded report day that has a file
 * there, with the key of the stored report the file is a copy of. That is the
 * day's own key, or `plainCopyOf` where the day was collected again after the
 * file was written. It is empty where the record had to be made again, so
 * nothing says which report the file holds.
 */
async function plainCopies(downloadsRoot, asset, rows) {
  const copies = new Map();
  for (const row of rows) {
    if (typeof row.objectKey !== 'string') continue;
    const file = await fs.lstat(archivePath(downloadsRoot, asset, row)).catch((error) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
      throw error;
    });
    if (file?.isFile()) copies.set(reportDayKey(row), row.plainCopyOf ?? row.objectKey);
  }
  return copies;
}

/** The record's rows, each naming the stored report its plain copy holds while
 * that is another than the day's own. */
function withCopies(rows, copies) {
  return rows.map(({ plainCopyOf: _before, ...row }) => {
    const copyOf = copies.get(reportDayKey(row));
    return copyOf === undefined || copyOf === row.objectKey ? row : { ...row, plainCopyOf: copyOf };
  });
}

async function hostedDownloadManifest(file, asset) {
  const stat = await fs.lstat(file).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!stat) return { objects: [] };
  if (!stat.isFile()) throw new Error('The customer archive manifest must be a regular file.');
  const manifest = await readJsonFile(file);
  if (manifest?.source !== 'panel-refresh' || manifest.asset !== asset || !Array.isArray(manifest.objects)) {
    throw new Error('The customer archive manifest is not owned by this report.');
  }
  return manifest;
}

/** Every report day the report store lists for a site, each with its newest
 * report. */
async function listedReports({ get, door, token, asset }) {
  const response = await get(
    doorUrl(door, 'api/signal-archives', { asset }),
    { headers: { authorization: `Bearer ${token}` } },
  );
  const body = response.ok ? await response.json() : null;
  if (body?.asset !== asset || !Array.isArray(body.manifest)) {
    throw new Error(`the list of stored reports for ${asset} answered HTTP ${response.status}`);
  }
  return body.manifest.map((row) => ({ ...row, asset }));
}

/** The record's rows as the store lists them now, without the days it no longer
 * lists. A day whose plain copy is still in the folder stays as it is. */
function stillStored(rows, listed, copies) {
  const byDay = new Map(listed.map((row) => [reportDayKey(row), row]));
  return withCopies(rows.flatMap((row) => {
    const day = reportDayKey(row);
    if (typeof row.objectKey !== 'string' || copies.get(day) === row.objectKey) return [row];
    return byDay.has(day) ? [byDay.get(day)] : [];
  }), copies);
}

/**
 * One property's pass. Every side effect is injectable. Returns what it did,
 * so a caller can tell a pass that refreshed nothing from a pass that never
 * ran.
 */
/** The door refused the site because it is archived: nothing was downloaded,
 * written or published for it. */
export class AssetArchived extends Error {
  constructor(asset) {
    super(`${asset} is archived, so its panel is not refreshed. Restore it on its Settings tab to refresh it.`);
    this.name = 'AssetArchived';
    this.asset = asset;
  }
}

export async function refreshAsset(asset, options, deps = {}) {
  panelReportPath(asset, options.analysisRoot);
  return withRefreshLock(asset, options, (historyDir) => refreshAssetLocked(asset, options, deps, historyDir));
}

/** Covers the report record as well as history/report publication, so a
 * concurrent CLI or scheduled pass cannot mix one pass's source and another's
 * trend. */
async function withRefreshLock(asset, options, work) {
  const historyDir = path.join(options.historyRoot ?? path.join(path.dirname(options.analysisRoot), 'history'), asset);
  await fs.mkdir(path.dirname(historyDir), { recursive: true });
  const release = await holdLock(`${historyDir}.refresh.lock`, (holder) => new Error(
    `Another panel refresh${holder === null ? '' : ` (process ${holder})`} is running for ${asset}; nothing was changed.`,
  ));
  try {
    return await work(historyDir);
  } finally {
    await release();
  }
}

/**
 * Deletes the plain copies an earlier version, or `signals:download`, left in a
 * site's folder. For after a pass that refreshed the site. A copy goes only when
 * the report store has just given the same report, byte for byte. Any other file
 * stays: a copy the store has no equal of, and a file the record does not name.
 * The stored reports themselves are only read.
 */
export async function removePlainCopies(asset, options, { get = fetch, token, stopAt = Infinity }) {
  return withRefreshLock(asset, options, async () => {
    const folder = path.join(options.downloadsRoot, asset);
    const { objects } = await readJsonFile(path.join(folder, 'manifest.json'));
    const rows = new Map(objects.map((row) => [reportDayKey(row), row]));
    const stored = storedReportReader({ get, door: options.door, token, asset });
    const outcome = { deleted: 0, bytes: 0, kept: 0, waiting: 0 };
    const emptied = new Set();
    for (const [day, copyOf] of await plainCopies(options.downloadsRoot, asset, objects)) {
      if (Date.now() >= stopAt) {
        outcome.waiting += 1;
        continue;
      }
      const row = rows.get(day);
      const file = archivePath(options.downloadsRoot, asset, row);
      const copy = await fs.readFile(file);
      let same = false;
      // The day's own report too: a download that was cut off leaves it in the
      // file without recording it.
      for (const key of new Set([copyOf || row.objectKey, row.objectKey])) {
        same ||= await stored(row, key).then((bytes) => bytes.equals(copy), () => false);
      }
      // Read once more, for a file that was changed while the store answered.
      if (!same || !(await fs.readFile(file)).equals(copy)) {
        outcome.kept += 1;
        continue;
      }
      await fs.unlink(file);
      outcome.deleted += 1;
      outcome.bytes += copy.length;
      emptied.add(path.dirname(file));
    }
    for (const report of emptied) {
      for (const directory of [report, path.dirname(report)]) {
        await fs.rmdir(directory).catch((error) => {
          if (!['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes(error.code)) throw error;
        });
      }
    }
    return outcome;
  });
}

async function refreshAssetLocked(asset, options, deps, historyDir) {
  const {
    get = fetch,
    token,
    windowDays,
    freshnessMaxAgeDays,
    /** The site's saved search market, from the settings refreshPanels read. */
    market = null,
    /** The pass's one collection-health read (readCollectionHealth). */
    collection = null,
    /** A customer server's own way to a stored report. Left out, a pass reads
     * each one through the ingest door. */
    readArchive: customerArchive,
    validateArchives,
    writeHistory = publishSignalHistory,
    analyze = analyzeSignalHistory,
    publish = publishExecutiveSnapshot,
    now = () => new Date().toISOString(),
  } = deps;

  const downloadsDir = path.join(options.downloadsRoot, asset);
  const analysisDir = panelReportPath(asset, options.analysisRoot);

  const sourceResponse = await get(
    doorUrl(options.door, 'api/panel-source', { asset, windowDays }),
    { headers: { authorization: `Bearer ${token}` } },
  );
  if (sourceResponse.status === 409) {
    let refusal = null;
    try { refusal = await sourceResponse.json(); } catch { refusal = null; }
    if (refusal?.error === 'asset_archived') throw new AssetArchived(asset);
  }
  if (!sourceResponse.ok) {
    throw new Error(
      `panel source for ${asset} answered HTTP ${sourceResponse.status}`,
    );
  }
  const source = await sourceResponse.json();
  if (source?.asset !== asset || !Array.isArray(source.manifest) || !Array.isArray(source.trend)) {
    throw new Error(`panel source for ${asset} is malformed or belongs to another asset`);
  }
  const manifestRows = source.manifest;
  const trendRows = source.trend;
  // Absent from an ingest that does not serve it yet.
  const pageSpeed = Array.isArray(source.pageSpeed) ? source.pageSpeed : [];
  const manifestFile = path.join(downloadsDir, 'manifest.json');

  const door = { get, door: options.door, token, asset };
  const previousManifest = customerArchive ? await hostedDownloadManifest(manifestFile, asset)
    : await readJsonFile(manifestFile).catch((error) => (error.code === 'ENOENT' ? { objects: [], partial: true } : null));
  const recordedRows = mergeManifest(Array.isArray(previousManifest?.objects) ? previousManifest.objects : [], []);
  // Nothing else names the days before this pass's window, so a record that is
  // damaged, or names only some days beside a site's history, is made again
  // from the store's list.
  const remake = !Array.isArray(previousManifest?.objects)
    || (previousManifest.partial === true && (await readCurrentGeneration(historyDir))?.asset === asset);
  // The days that left the panel, or went back to an older report, because the
  // store did not list the recorded one. Each follows the store's list from
  // then on, as when the right database comes after an older one.
  const unlisted = Array.isArray(previousManifest?.notListed) ? previousManifest.notListed : [];
  const unlistedDays = new Set(unlisted.map(reportDayKey));
  const listed = remake || unlisted.length > 0
    ? (await listedReports(door)).filter((row) => remake || unlistedDays.has(reportDayKey(row))) : [];
  // A row from the list says which report the day's file holds, as far as the
  // record knows it.
  const held = new Map([...unlisted.map((row) => [reportDayKey(row), row.plainCopyOf ?? '']),
    ...recordedRows.map((row) => [reportDayKey(row), row.plainCopyOf ?? row.objectKey])]);
  const previousRows = mergeManifest(recordedRows, listed.map((row) => ({ ...row, plainCopyOf: held.get(reportDayKey(row)) ?? '' })));
  // The object key carries the content hash, so a report the collector revised
  // has a new key, and one it confirmed unchanged keeps its key.
  const recorded = new Map(previousRows.map((row) => [reportDayKey(row), row.objectKey]));
  const newReports = manifestRows.filter((row) => recorded.get(reportDayKey(row)) !== row.objectKey).length;
  const copies = customerArchive ? new Map() : await plainCopies(options.downloadsRoot, asset, previousRows);
  const stored = storedReportReader(door);
  let storeFailed = false;
  const readArchive = customerArchive ?? (async (row) => {
    try {
      return await stored(row);
    } catch (error) {
      // The copy an earlier version kept stands in for a report the store
      // cannot give.
      if (copies.get(reportDayKey(row)) !== row.objectKey) throw error;
      storeFailed ||= !(error instanceof StoredReportMissing);
      return fs.readFile(archivePath(options.downloadsRoot, asset, row));
    }
  });

  const refreshedAt = now();
  /** Records the reports and reads them into the history. The record goes on
   * naming the reports of `before` that `rows` has not. */
  const readReports = async (rows, before) => {
    const keys = new Set(rows.map((row) => row.objectKey));
    const notListed = [...new Map(before.map((row) => [row.objectKey, row])).values()].filter((row) => !keys.has(row.objectKey));
    validateArchives?.(rows);
    await writeDownloadsManifest(downloadsDir, {
      downloadedAt: refreshedAt,
      source: 'panel-refresh',
      asset,
      filters: { from: source?.from ?? null, to: null, integration: null, report: null },
      objects: rows,
      ...(notListed.length > 0 ? { notListed } : {}),
    }, customerArchive ? 0o600 : 0o644);
    const freshness = freshnessReport({
      asset,
      manifest: rows,
      maxAgeDays: freshnessMaxAgeDays,
      refreshedAt,
      collection,
      pageSpeedDates: [...new Set(pageSpeed.map((row) => row.reportDate))],
    });
    applyProductDataAvailability(freshness, await localProductDataAvailability(options.downloadsRoot, asset, rows, 'metrics-availability', readArchive),
      (await localProductDataAvailability(options.downloadsRoot, asset, rows, 'metrics-collection', readArchive))[0] ?? null);
    const { trackedSearchRosters, ...stability } = await localStabilityReport(options.downloadsRoot, asset, rows, readArchive);
    freshness.stability = stability;
    if (trackedSearchRosters.length) freshness.trackedSearchRosters = trackedSearchRosters;
    const history = await writeHistory({ asset, input: downloadsDir, output: historyDir, readArchive });
    // The copy can have been edited. The next pass reads every report again, as
    // after a run over files.
    if (storeFailed) await fs.writeFile(path.join(historyDir, ARCHIVE_MARKS), '{}\n');
    return { freshness, history };
  };

  const merged = withCopies(mergeManifest(previousRows, manifestRows.map((row) => ({ ...row, asset }))), copies);
  let reportsGone = 0;
  let read;
  try {
    read = await readReports(merged, unlisted);
  } catch (error) {
    if (!(error instanceof StoredReportMissing)) throw error;
    // A database restored from an earlier backup no longer lists every report
    // the record names. The record follows the store's list then. A report the
    // store lists and cannot give fails again.
    const rows = stillStored(merged, await listedReports(door), copies);
    reportsGone = merged.length - rows.length;
    read = await readReports(rows, [...unlisted, ...merged]);
  }
  const { freshness, history } = read;
  const analysisStartedAt = now();
  const analysis = await analyze({
    asset, history: historyDir, generation: history.generation,
    output: analysisDir, reclamationTargets: null,
    configReadOptions: { door: options.door, token, fetchImpl: get },
    market, limits: options.limits ?? {},
    reportFiles: {
      [TREND_FILE]: trendCsv(trendRows),
      ...(pageSpeed.length > 0 ? { [PAGE_SPEED_FILE]: pageSpeedCsv(pageSpeed) } : {}),
      [FRESHNESS_FILE]: `${JSON.stringify(freshness, null, 2)}\n`,
    },
  });
  const analysisCompletedAt = now();

  let publication = { status: 'skipped', reason: 'local preview (--no-publish)' };
  if (options.publish !== false) {
    const snapshot = analysis?.executiveSnapshot;
    const generatedMs = Date.parse(snapshot?.generatedAt);
    if (analysis?.asset !== asset || snapshot?.asset !== asset
      || !Number.isInteger(analysis?.archiveCount) || analysis.archiveCount < 0
      || snapshot?.sourceArchiveCount !== analysis.archiveCount
      || snapshot?.generatedAt !== analysis.analyzedAt
      || !Number.isFinite(generatedMs)
      || snapshot.generatedAt !== new Date(generatedMs).toISOString()
      || generatedMs < Date.parse(analysisStartedAt) || generatedMs > Date.parse(analysisCompletedAt)) {
      throw new Error('Recommendations not published: no matching completed analysis from this refresh.');
    }
    if (analysis.archiveCount === 0) {
      publication = { status: 'skipped', reason: 'no archived source reports; prior advice retained' };
    } else {
      try {
        const published = await publish({ asset, snapshot, door: options.door, token });
        publication = { status: 'published', ...published, generatedAt: snapshot.generatedAt };
      } catch (error) {
        throw new Error(`Recommendation publication not confirmed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  return {
    asset,
    version: analysis?.report?.version ?? null,
    archivesFetched: newReports,
    reportsGone,
    trendRows: trendRows.length,
    freshness,
    publication,
  };
}

export async function refreshPanels(options, deps = {}) {
  const token = deps.token ?? (await operatorToken());
  const documents = await readConfigSnapshot({
    door: options.door, token, fetchImpl: deps.fetchImpl,
  });
  const saved = documents.get(ROSTER_DOCUMENT);
  if (!saved) throw new Error('Panel refresh settings are not stored yet. Run pnpm config:seed before refreshing panels.');
  const { assets, refresh } = saved.body;
  if (!assets || typeof assets !== 'object' || Array.isArray(assets)
    || Object.values(assets).some((entry) => !entry || typeof entry !== 'object'
      || Array.isArray(entry) || typeof entry.enabled !== 'boolean')
    || (refresh !== undefined && (!refresh || typeof refresh !== 'object' || Array.isArray(refresh)
      || [refresh.windowDays, refresh.freshnessMaxAgeDays].some((value) => value !== undefined
        && (!Number.isFinite(value) || value < 1))))) {
    throw new Error('Stored panel refresh settings are invalid. No assets were refreshed.');
  }
  const roster = parseRoster(JSON.stringify(saved.body));
  const windowDays = options.windowDays ?? roster.windowDays;
  console.log(`Panel refresh settings: database version ${saved.version}`);
  const copiesStopAt = Date.now() + COPIES_STOP_MS;
  const targets = selectAssets(roster, options);
  const collection = await (deps.readCollection ?? readCollectionHealth)({ fetchImpl: deps.fetchImpl ?? fetch });
  if (!collection.available) console.log('Collection health: not read; panels record it as unavailable.');
  const results = [];
  const failures = [];
  const archived = [];
  for (const target of targets) {
    try {
      const result = await refreshAsset(target.asset, options, {
        ...deps,
        token,
        windowDays,
        freshnessMaxAgeDays: roster.freshnessMaxAgeDays,
        market: storedSearchMarket(documents, target.asset),
        collection,
      });
      results.push(result);
      const stale = result.freshness.stale;
      console.log(
        `${target.asset}: ${result.archivesFetched} new archive(s), ` +
          `${result.trendRows} trend row(s), ` +
          (result.freshness.fresh
            ? `fresh within ${roster.freshnessMaxAgeDays}d`
            : `STALE (${stale.length > 0 ? stale.join(', ') : 'no source'})`),
      );
      if (result.reportsGone > 0) {
        console.log(`${target.asset}: ${result.reportsGone} recorded report(s) are not in the report store and left the panel. They return once it lists them again.`);
      }
      console.log(`${target.asset}: recommendations ${result.publication.status === 'published'
        ? `${result.publication.created ? 'published' : 'already published'} (${result.publication.id}); analysis ${result.publication.generatedAt}`
        : `not published — ${result.publication.reason}`}`);
    } catch (error) {
      if (error instanceof AssetArchived) {
        archived.push(target.asset);
        console.log(`${target.asset}: ${error.message}`);
        continue;
      }
      // One property's broken lane must not cost every other property its
      // refresh — the pass reports what failed and keeps going.
      const message = error instanceof Error ? error.message : String(error);
      failures.push({ asset: target.asset, message });
      console.error(`${target.asset}: refresh failed — ${message}`);
    }
  }
  // Only for the sites this pass refreshed and published, and after the last of
  // them, so that no site waits for its panel. A copy that stays costs only disk
  // space: nothing here fails the pass.
  for (const { asset } of options.publish === false ? [] : results) {
    try {
      const { deleted, bytes, kept, waiting } = await removePlainCopies(asset, options, { get: deps.get, token, stopAt: copiesStopAt });
      if (deleted > 0) console.log(`${asset}: deleted ${deleted} plain report copies (${(bytes / 1e6).toFixed(1)} MB). The reports stay compressed in the report store.`);
      if (kept > 0) console.log(`${asset}: kept ${kept} plain report copies, because the report store did not give the same reports.`);
      if (waiting > 0) console.log(`${asset}: ${waiting} plain report copies wait for the next refresh.`);
    } catch (error) {
      console.error(`${asset}: plain report copies not deleted — ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { results, failures, archived };
}

const isEntrypoint = invokedDirectly(process.argv[1], import.meta.url);
if (isEntrypoint) {
  try {
    const { failures } = await refreshPanels(parseArgs(process.argv.slice(2)));
    if (failures.length > 0) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    usage();
    process.exitCode = 1;
  }
}
