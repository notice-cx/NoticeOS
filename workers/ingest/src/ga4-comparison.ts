import type { Ga4PropertyQuota, Ga4RealtimeDay } from '@noticeos/contract';
import { GA4_REPORT_TIMEOUT_MS } from '@noticeos/contract/provider-requests';
import { javascriptInstant, type WorkspaceStore } from '@noticeos/postgres';
import { cachedGa4Read, ga4CacheScope, type Ga4ReadCache } from './ga4-read-cache.js';
import { Ga4ReadError, ga4ReadFailure } from './ga4-read-errors.js';
import { combineGa4Quota, confirmCoreQuota, parseGa4CoreQuota, recordGa4Quota, quotaPressure } from './ga4-quota.js';
import { GA4_CORE_BACKOFF_CODE, ga4CoreCooldown, readGa4CoreReport } from './ga4-core.js';
import { normalizeSignalError, SignalError } from './signal-store.js';
import { arrayField, asRecord, stringField } from './shared.js';
import { dateInTimeZone, isValidTimeZone, shiftCalendarDate, zonedHourStartMs } from './time-zone.js';
import { reportingTimeZoneOn, type TimeZoneChange } from './time-zone-change.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const ROW_LIMIT = 10_000;
/** Google pretty-prints a minute row at about 180 bytes, so a report inside its
 * row limit can pass the shared 1 MB bound. */
const MAX_REPORT_BYTES = ROW_LIMIT * 300;
type Report = { day: Ga4RealtimeDay; quota: Ga4PropertyQuota | null; basis: string; lastWeekHasRows?: boolean };
type PreviousComparison = { basis: string; minutes: (number | null)[]; hasRows: boolean | undefined };
/** A stored report's payload. */
type SavedReport = Ga4RealtimeDay & { comparisonBasis?: string; lastWeekHasRows?: boolean };
type ReportRead = { store: WorkspaceStore; clock: () => number; previous: PreviousComparison | null };
export type SharedComparisons = Map<string, Promise<{ value: Report; observedAt: string }>>;
type Attempt = { observed_at: string; next_attempt_at: string; error_code: string | null; payload: string | null };

export async function comparisonAttempt(store: WorkspaceStore, asset: string, property: string, date: string, zone: string, successOnly = false): Promise<Attempt | null> {
  const [row] = await store.read(tx => tx.query<Attempt>(`SELECT observed_at, next_attempt_at, error_code, payload::text
    FROM noticeos.traffic_comparison_reports WHERE asset_id=$1 AND property_ref=$2 AND comparison_day=$3::date AND time_zone=$4
      AND ($5::boolean=false OR payload IS NOT NULL) ORDER BY observed_at DESC LIMIT 1`, [asset, property, date, zone, successOnly]));
  return row ?? null;
}

/** Calendar-clock alignment preserves the comparison across DST. Ambiguous
 * repeated minutes stay unknown instead of assigning traffic to a guessed fold. */
export function alignComparisonMinutes(values: (number | null)[], fromStart: number, toStart: number, length: number, zone: string): (number | null)[] {
  const formatter = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const keys = Array.from({ length }, (_, i) => formatter.format(toStart + i * MINUTE));
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  const prior = new Map<string, number | null>();
  values.forEach((value, index) => {
    const key = formatter.format(fromStart + index * MINUTE);
    prior.set(key, prior.has(key) ? null : value);
  });
  return keys.map(key => counts.get(key) === 1 ? prior.get(key) ?? null : null);
}

export function emptyComparison(nowMs: number, zone: string): Ga4RealtimeDay {
  const date = dateInTimeZone(nowMs, zone);
  const start = zonedHourStartMs(date, 0, zone), end = zonedHourStartMs(shiftCalendarDate(date, 1), 0, zone);
  return { date, timeZone: zone, startAt: new Date(start).toISOString(), endAt: new Date(end).toISOString(),
    minutes: Array<number | null>((end - start) / MINUTE).fill(null), sameDayLastWeek: null };
}

/** Google leaves out a minute nobody was active in, so a finished day without
 * an active minute is one it has no rows for: unknown, not a measured zero.
 * `known` was read from Google's own rows, because aligning a day across a
 * clock change can drop its only active minute. A report saved without it
 * leaves the minutes, which can hold a day without rows as zeros. */
const hasRows = (finishedDay: (number | null)[], known: boolean | undefined): boolean =>
  known ?? finishedDay.some(value => value !== null && value > 0);
const unknownDay = (minutes: (number | null)[]): null[] => minutes.map(() => null);

// One code per check, so a refused report names what it failed. `malformed`
// and `incomplete` keep each code in its health failure kind.
const refused = (check: string) => new SignalError(`ga4_comparison_${check}`, 'GA4 returned an incomplete activity comparison.');

/** One calendar range of processed minutes. A request asks for one range only:
 * with two, GA4 adds a `dateRange` column and its `rowCount` no longer counts
 * the rows sent, so a complete answer could not be told from a truncated one. */
async function minuteReport(property: string, accessToken: string, fetchImpl: typeof fetch, nowMs: number,
  startDate: string, endDate: string, read: ReportRead): Promise<{ zone: string; rows: unknown[]; quota: Ga4PropertyQuota | null }> {
  const init = {
    method: 'POST', headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ dimensions: [{ name: 'dateHourMinute' }], metrics: [{ name: 'activeUsers' }], dateRanges: [{ startDate, endDate }],
      orderBys: [{ dimension: { dimensionName: 'dateHourMinute' } }], limit: ROW_LIMIT, returnPropertyQuota: true }),
    signal: AbortSignal.timeout(GA4_REPORT_TIMEOUT_MS),
  };
  const { response, body: raw } = await readGa4CoreReport(read.store, property, fetchImpl, init,
    { lane: 'ga4-comparison', clock: read.clock, maxBytes: MAX_REPORT_BYTES });
  if (!response.ok) throw ga4ReadFailure('ga4_comparison', response, raw, nowMs, read.clock());
  const record = asRecord(raw), metadata = asRecord(record?.metadata);
  const dimensionHeaders = arrayField(record, 'dimensionHeaders'), metricHeaders = arrayField(record, 'metricHeaders');
  if (dimensionHeaders.length !== 1 || stringField(asRecord(dimensionHeaders[0]), 'name') !== 'dateHourMinute' ||
    metricHeaders.length !== 1 || stringField(asRecord(metricHeaders[0]), 'name') !== 'activeUsers') throw refused('malformed_headers');
  const zone = stringField(metadata, 'timeZone');
  if (!zone || !isValidTimeZone(zone)) throw refused('malformed_time_zone');
  if (metadata?.dataLossFromOtherRow === true) throw refused('incomplete_other_row');
  if (metadata?.subjectToThresholding === true) throw refused('incomplete_thresholded');
  if (arrayField(metadata, 'samplingMetadatas').length > 0) throw refused('incomplete_sampled');
  const rows = arrayField(record, 'rows');
  const rowCount = record?.rowCount ?? 0;
  if (typeof rowCount !== 'number' || rowCount !== rows.length || rows.length > ROW_LIMIT) throw refused('incomplete_row_count');
  return { zone, rows, quota: parseGa4CoreQuota(record) };
}

/** Reports cover only two bounded calendar ranges, including neighbouring
 * property dates so an installation clock need not match its GA4 property. */
export async function collectComparison(property: string, accessToken: string, fetchImpl: typeof fetch, nowMs: number,
  zone: string, read: ReportRead, changes: readonly TimeZoneChange[] = []): Promise<Report> {
  const day = emptyComparison(nowMs, zone), priorDate = shiftCalendarDate(day.date, -7);
  const current = await minuteReport(property, accessToken, fetchImpl, nowMs, shiftCalendarDate(day.date, -1), 'today', read);
  const propertyZone = current.zone;
  const basis = comparisonBasis(propertyZone, changes);
  const saved = read.previous?.basis === basis ? read.previous.minutes : null;
  const lastWeek = saved?.length === day.minutes.length ? null
    : await minuteReport(property, accessToken, fetchImpl, nowMs, shiftCalendarDate(priorDate, -1), shiftCalendarDate(priorDate, 1), read);
  const start = Date.parse(day.startAt), priorStart = zonedHourStartMs(priorDate, 0, zone);
  const priorEnd = zonedHourStartMs(shiftCalendarDate(priorDate, 1), 0, zone);
  const prior = Array<number | null>((priorEnd - priorStart) / MINUTE).fill(0);
  const today = new Map<number, number | null>();
  const providerToday = dateInTimeZone(nowMs, propertyZone);
  const clocks = new Map<string, Intl.DateTimeFormat>();
  const hours = new Map<string, number>();
  /** A row's instant, count and any other instant its local clock repeats at.
   * A repeated minute has no count, only whether anyone was active in it. */
  const placed = (rawRow: unknown, seen: Set<string>, providerZone: string) => {
    const row = asRecord(rawRow), dims = arrayField(row, 'dimensionValues'), metrics = arrayField(row, 'metricValues');
    const stamp = stringField(asRecord(dims[0]), 'value'), count = stringField(asRecord(metrics[0]), 'value');
    if (dims.length !== 1 || metrics.length !== 1) throw refused('malformed_row');
    if (!stamp || !/^\d{12}$/.test(stamp)) throw refused('malformed_stamp');
    if (!count || !/^\d+$/.test(count) || !Number.isSafeInteger(Number(count))) throw refused('malformed_count');
    if (seen.has(stamp)) throw refused('malformed_duplicate_row');
    seen.add(stamp);
    const date = `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}`;
    const hour = Number(stamp.slice(8, 10)), minute = Number(stamp.slice(10));
    if (hour > 23 || minute > 59) throw refused('malformed_minute');
    const reportZone = reportingTimeZoneOn(changes, date, providerZone, providerToday);
    const hourKey = `${reportZone}:${date}:${hour}`;
    let hourStart = hours.get(hourKey);
    if (hourStart === undefined) {
      hourStart = zonedHourStartMs(date, hour, reportZone);
      if (dateInTimeZone(hourStart, reportZone) !== date) throw refused('malformed_hour_date');
      hours.set(hourKey, hourStart);
    }
    const at = hourStart + minute * MINUTE;
    let formatter = clocks.get(reportZone);
    if (!formatter) {
      formatter = new Intl.DateTimeFormat('en-GB', { timeZone: reportZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
      clocks.set(reportZone, formatter);
    }
    const key = `${stamp.slice(8, 10)}:${stamp.slice(10)}`;
    const repeated = [-HOUR, -HOUR / 2, HOUR / 2, HOUR].map(offset => at + offset).filter(candidate => formatter.format(candidate) === key);
    if (formatter.format(at) !== key) throw refused('malformed_clock');
    return { at, count: repeated.length > 0 ? null : Number(count), repeated, active: Number(count) > 0 };
  };
  const seenToday = new Set<string>();
  for (const row of current.rows) {
    const { at, count, repeated } = placed(row, seenToday, current.zone);
    const index = (at - start) / MINUTE;
    if (index < 0 || index >= day.minutes.length) continue;
    today.set(index, count);
    for (const repeatedAt of repeated) {
      const other = (repeatedAt - start) / MINUTE;
      if (other >= 0 && other < day.minutes.length) today.set(other, null);
    }
  }
  const seenLastWeek = new Set<string>();
  let known = lastWeek ? false : read.previous?.hasRows;
  if (lastWeek) {
    for (const row of lastWeek.rows) {
      const { at, count, repeated, active } = placed(row, seenLastWeek, lastWeek.zone);
      const previous = (at - priorStart) / MINUTE;
      if (previous >= 0 && previous < prior.length) prior[previous] = count;
      if (active && [at, ...repeated].every(instant => instant >= priorStart && instant < priorEnd)) known = true;
    }
  }
  // Explicit/omitted trailing zeros in an intraday report do not prove that
  // GA4 processed those minutes. Keep the newest nonzero minute provisional.
  const edge = Math.min(Math.floor((nowMs - start) / MINUTE), Math.max(-1, ...[...today].filter(([, value]) => value !== null && value > 0).map(([index]) => index)));
  day.minutes = day.minutes.map((_, i) => i < edge ? today.has(i) ? today.get(i)! : 0 : null);
  const aligned = lastWeek ? alignComparisonMinutes(prior, priorStart, start, day.minutes.length, zone) : saved;
  const lastWeekHasRows = aligned ? hasRows(aligned, known) : false;
  // Unknown minutes rather than no minutes: a saved day is not asked for again.
  day.sameDayLastWeek = aligned && !lastWeekHasRows ? unknownDay(aligned) : aligned;
  return { day, basis, lastWeekHasRows, quota: lastWeek ? combineGa4Quota(current.quota, lastWeek.quota) : current.quota };
}

function comparisonBasis(propertyZone: string, changes: readonly TimeZoneChange[]): string {
  return JSON.stringify([propertyZone, changes]);
}

export type ComparisonObservation = { observedAt: string; nextAttemptAt: string; ok: boolean; code?: string };
export async function updateComparison(env: IngestEnv, input: { asset: string; property: string; token: string; zone: string; nowMs: number;
  fetchImpl: typeof fetch; cache: Ga4ReadCache | null; changes?: readonly TimeZoneChange[]; clock?: () => number;
  shared: SharedComparisons; /** An operator's on-demand read: the stored retry time does not hold it back. */ force?: boolean }): Promise<ComparisonObservation | null> {
  const { asset, property, token, zone, nowMs, fetchImpl, changes = [], shared } = input;
  const date = dateInTimeZone(nowMs, zone);
  const prior = input.force ? null : await comparisonAttempt(env.STORE, asset, property, date, zone);
  if (prior && Date.parse(javascriptInstant(prior.next_attempt_at)) > nowMs) return null;
  const cooling = await ga4CoreCooldown(env.STORE, property, nowMs);
  if (cooling) return input.force
    ? { observedAt: new Date(nowMs).toISOString(), nextAttemptAt: cooling, ok: false, code: GA4_CORE_BACKOFF_CODE } : null;
  let observedAt = new Date(nowMs).toISOString(), nextAttemptAt = new Date(nowMs + HOUR).toISOString();
  let payload: string | null = null, code: string | null = null;
  let quota: Ga4PropertyQuota | null = null;
  try {
    const key = JSON.stringify([property, date, zone, changes]);
    let read = shared.get(key);
    if (!read) {
      read = (async () => {
        const success = input.force ? null : prior?.payload ? prior : await comparisonAttempt(env.STORE, asset, property, date, zone, true);
        const saved = success?.payload ? JSON.parse(success.payload) as SavedReport : null;
        const previous = saved?.comparisonBasis && saved.sameDayLastWeek
          ? { basis: saved.comparisonBasis, minutes: saved.sameDayLastWeek, hasRows: saved.lastWeekHasRows } : null;
        return cachedGa4Read(input.cache && { ...input.cache, scope: await ga4CacheScope([input.cache.scope, changes]), version: `comparison-minutes-v2:${date}:${zone}` },
          'comparison', nowMs, HOUR, () => collectComparison(property, token, fetchImpl, nowMs, zone, {
            store: env.STORE, clock: input.clock ?? (() => nowMs), previous,
          }, changes));
      })();
      shared.set(key, read);
    }
    const result = await read;
    observedAt = result.observedAt;
    quota = await confirmCoreQuota(env, { asset, lane: 'ga4-comparison', propertyRef: property, quota: result.value.quota, at: observedAt });
    nextAttemptAt = new Date(Date.parse(observedAt) + (quotaPressure(quota).length ? 4 * HOUR : HOUR)).toISOString();
    payload = JSON.stringify({ ...result.value.day, comparisonBasis: result.value.basis,
      lastWeekHasRows: result.value.lastWeekHasRows } satisfies SavedReport);
  } catch (error) {
    const normalized = normalizeSignalError(error, 'The activity comparison is unavailable.');
    if (normalized.code === 'ga4_read_in_progress') return null;
    if (normalized.code === GA4_CORE_BACKOFF_CODE) {
      const retry = await ga4CoreCooldown(env.STORE, property, input.clock?.() ?? nowMs);
      return input.force && retry ? { observedAt, nextAttemptAt: retry, ok: false, code: normalized.code } : null;
    }
    code = normalized.code;
    const quotaRetry = await ga4CoreCooldown(env.STORE, property, input.clock?.() ?? nowMs);
    if (quotaRetry && Date.parse(quotaRetry) > Date.parse(nextAttemptAt)) nextAttemptAt = quotaRetry;
    if (error instanceof Ga4ReadError && !quotaRetry) nextAttemptAt = new Date(Math.max(Date.parse(nextAttemptAt), Date.parse(error.nextAttemptAt))).toISOString();
    console.warn(JSON.stringify({ event: 'ga4_comparison_refused', asset, propertyRef: property, code }));
  }
  await env.STORE.write(tx => tx.execute(`INSERT INTO noticeos.traffic_comparison_reports
    (workspace_id,asset_id,property_ref,comparison_day,time_zone,observed_at,next_attempt_at,payload,error_code)
    VALUES($1::uuid,$2,$3,$4::date,$5,$6::timestamptz,$7::timestamptz,$8::jsonb,$9) ON CONFLICT DO NOTHING`,
  [tx.workspaceId, asset, property, date, zone, observedAt, nextAttemptAt, payload, code]));
  if (code === null) await recordGa4Quota(env, { asset, lane: 'ga4-comparison', propertyRef: property, quota, at: observedAt, confirmed: true });
  return { observedAt, nextAttemptAt, ok: code === null, ...(code ? { code } : {}) };
}

/** Display reads retain the last successful backfill through a failed refresh. */
export async function backfillComparison(store: WorkspaceStore, asset: string, property: string, day: Ga4RealtimeDay): Promise<void> {
  const latest = await comparisonAttempt(store, asset, property, day.date, day.timeZone);
  const success = latest?.payload ? latest : await comparisonAttempt(store, asset, property, day.date, day.timeZone, true);
  day.comparisonError = latest?.error_code ?? (success ? null : 'ga4_comparison_waiting');
  if (!success?.payload) return;
  const report = JSON.parse(success.payload) as SavedReport;
  if (report.startAt !== day.startAt || report.minutes.length !== day.minutes.length) return;
  day.comparisonObservedAt = javascriptInstant(success.observed_at);
  day.minutes = day.minutes.map((value, i) => report.minutes[i] ?? value);
  // Google's finished report settles last week. Without rows there, the zeros
  // this installation's own live reads kept must not draw a line either.
  if (report.sameDayLastWeek && !hasRows(report.sameDayLastWeek, report.lastWeekHasRows)) day.sameDayLastWeek = unknownDay(report.sameDayLastWeek);
  else day.sameDayLastWeek = day.sameDayLastWeek?.map((value, i) => report.sameDayLastWeek?.[i] ?? value) ?? report.sameDayLastWeek;
}
