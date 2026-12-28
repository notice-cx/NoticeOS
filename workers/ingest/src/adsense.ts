import { ADSENSE_READ_SCOPE as READ_SCOPE, amountToMinorUnits, siteHost, type CollectNowSite, type DiscoveredSite, type ScheduledRunResult } from '@noticeos/contract';
import { adSenseAssignments, isAdSenseSite } from '@noticeos/contract/configuration';
import { isSupportedCurrency } from '@noticeos/contract/money';
import { calendarOffset } from '@noticeos/contract/reporting-calendar';
import { ADSENSE_REVENUE_SOURCE } from '@noticeos/contract/revenue-sources';
import type { Transaction } from '@noticeos/postgres';
import { hostGoogleClient, publishCurrentIntegration, resolveCredential } from './credentials.js';
import { refreshGoogleAccessToken } from './google-auth.js';
import { eligibleAssets } from './hygiene.js';
import { observeIntegration, tryHealthConnection } from './integration-health-context.js';
import { claimLease, releaseLease } from './integration-leases.js';
import { LANE_REGISTER, type LaneRegister } from './lane-mapping.js';
import { asRecord, stringField } from './shared.js';
import { boundedResponseJson, SignalError } from './signal-store.js';

const API = 'https://adsense.googleapis.com/v2/';
const ACCOUNT = /^accounts\/pub-[0-9]+$/u;
const REPORT_ID = /^[a-zA-Z0-9:_-]+$/u;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const MAX_PAGES = 20;
const REPORT_LIMIT = 62;
export const ADSENSE_REVENUE_CAPABILITY = 'adsense-revenue';

type Target = { asset: string; site: string };
type Report = { currency: string; days: Map<string, number> };
type Window = { start: string; end: string };

function invalid(): never {
  throw new SignalError('adsense_invalid_response', 'Google returned an unreadable AdSense response.');
}

function list(value: unknown): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) invalid();
  return value;
}

function object(value: unknown): Record<string, unknown> {
  return asRecord(value) ?? invalid();
}

async function get(path: string, token: string, fetchImpl: typeof fetch, query?: URLSearchParams) {
  const url = new URL(path, API);
  if (query) url.search = query.toString();
  const answer = await fetchImpl(url, {
    headers: { authorization: `Bearer ${token}` },
    // workerd does not support redirect: 'error'; manual keeps the token off a redirect's target.
    redirect: 'manual',
    signal: AbortSignal.timeout(12_000),
  });
  if (!answer.ok) {
    await answer.body?.cancel();
    throw new SignalError(`adsense_http_${answer.status}`, 'Google refused an AdSense request.');
  }
  return object(await boundedResponseJson(answer, 'AdSense', 512_000));
}

async function readPages(path: string, field: string, token: string, fetchImpl: typeof fetch) {
  const rows: unknown[] = [];
  let page: string | null = null;
  for (let i = 0; i < MAX_PAGES; i++) {
    const query = new URLSearchParams({ pageSize: '100' });
    if (page) query.set('pageToken', page);
    const result = await get(path, token, fetchImpl, query);
    rows.push(...list(result[field]));
    const next = stringField(result, 'nextPageToken');
    if (!next) return rows;
    if (next === page) invalid();
    page = next;
  }
  return invalid();
}

/** The Google client a grant refreshes through: the one stored beside it, or,
 * for a grant stored with no client field, the hosted server's own client it
 * was issued under. Half a stored client is no client: the host's never
 * completes it. */
function adSenseClient(env: IngestEnv, fields: Record<string, string>): { clientId: string; clientSecret: string } | null {
  const { ADSENSE_CLIENT_ID: clientId, ADSENSE_CLIENT_SECRET: clientSecret } = fields;
  if (clientId || clientSecret) return clientId && clientSecret ? { clientId, clientSecret } : null;
  return hostGoogleClient(env);
}

async function accessToken(env: IngestEnv, fields: Record<string, string>, fetchImpl: typeof fetch): Promise<string> {
  const client = adSenseClient(env, fields);
  const refreshToken = fields.ADSENSE_REFRESH_TOKEN;
  if (!client || !refreshToken) throw new SignalError('adsense_credential_missing', 'Connect AdSense in Integrations.');
  return refreshGoogleAccessToken({ ...client, refreshToken, account: null, scopes: [READ_SCOPE] }, fetchImpl, READ_SCOPE);
}

export function adSenseFailure(error: unknown): 'refused' | 'unreachable' {
  return error instanceof SignalError && /(?:_http_(?:400|401|403)|_revoked|_scope|_credential_missing)$/.test(error.code)
    ? 'refused' : 'unreachable';
}

const failureCode = (error: unknown) => error instanceof SignalError ? error.code : 'adsense_unreachable';

async function accounts(token: string, fetchImpl: typeof fetch) {
  return (await readPages('accounts', 'accounts', token, fetchImpl)).map(value => {
    const name = stringField(object(value), 'name');
    if (!name || !ACCOUNT.test(name)) invalid();
    return name;
  });
}

export async function checkAdSense(env: IngestEnv, fields: Record<string, string>, fetchImpl: typeof fetch): Promise<'accepted' | 'refused' | 'unreachable'> {
  try {
    const token = await accessToken(env, fields, fetchImpl);
    return (await accounts(token, fetchImpl)).length ? 'accepted' : 'refused';
  } catch (error) {
    return adSenseFailure(error);
  }
}

export async function discoverAdSense(env: IngestEnv, fields: Record<string, string>, fetchImpl: typeof fetch): Promise<DiscoveredSite[]> {
  const token = await accessToken(env, fields, fetchImpl);
  const sites: DiscoveredSite[] = [];
  for (const account of await accounts(token, fetchImpl)) {
    for (const value of await readPages(`${account}/sites`, 'sites', token, fetchImpl)) {
      const record = object(value);
      const ref = stringField(record, 'name');
      const label = stringField(record, 'domain');
      if (!isAdSenseSite(ref) || !ref.startsWith(`${account}/sites/`) || !label) invalid();
      sites.push({
        lane: 'adsense', ref, label, host: siteHost(label),
        mapping: { adsenseSite: ref }, ready: record.state === 'READY',
      });
    }
  }
  return sites;
}

function reportWindow(now: number, timeZone: string): Window {
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  const firstOfMonth = `${today.slice(0, 7)}-01`;
  return {
    start: `${calendarOffset(firstOfMonth, -1).slice(0, 7)}-01`,
    end: calendarOffset(today, -1),
  };
}

async function siteReport(target: Target, range: Window, token: string, fetchImpl: typeof fetch): Promise<Report | null> {
  const site = await get(target.site, token, fetchImpl);
  const id = stringField(site, 'reportingDimensionId');
  if (site.name !== target.site || !id || !REPORT_ID.test(id)) invalid();

  const query = new URLSearchParams({
    dateRange: 'CUSTOM', reportingTimeZone: 'GOOGLE_TIME_ZONE',
    metrics: 'ESTIMATED_EARNINGS', filters: `OWNED_SITE_ID==${id}`, limit: String(REPORT_LIMIT),
  });
  query.append('dimensions', 'DATE');
  query.append('dimensions', 'OWNED_SITE_ID');
  for (const [field, date] of [['startDate', range.start], ['endDate', range.end]] as const) {
    const [year, month, day] = date.split('-');
    query.set(`${field}.year`, year!);
    query.set(`${field}.month`, String(Number(month)));
    query.set(`${field}.day`, String(Number(day)));
  }
  const account = target.site.split('/').slice(0, 2).join('/');
  const result = await get(`${account}/reports:generate`, token, fetchImpl, query);
  const rows = list(result.rows);
  if (Number(result.totalMatchedRows ?? 0) !== rows.length || rows.length > REPORT_LIMIT) invalid();
  if (rows.length === 0) return null;
  const headers = list(result.headers).map(object);
  const dateIndex = headers.findIndex(header => header.name === 'DATE');
  const siteIndex = headers.findIndex(header => header.name === 'OWNED_SITE_ID');
  const amountIndex = headers.findIndex(header => header.name === 'ESTIMATED_EARNINGS');
  const currency = stringField(headers[amountIndex] ?? null, 'currencyCode');
  if (dateIndex < 0 || siteIndex < 0 || !currency || !isSupportedCurrency(currency)) invalid();

  const days = new Map<string, number>();
  for (const row of rows) {
    const cells = list(object(row).cells).map(object);
    const date = stringField(cells[dateIndex] ?? null, 'value');
    const raw = stringField(cells[amountIndex] ?? null, 'value');
    if (!date || !DATE.test(date) || date !== calendarOffset(date, 0) || date < range.start || date > range.end ||
        days.has(date) || cells[siteIndex]?.value !== id || !raw || !/^-?\d+(?:\.\d+)?$/u.test(raw)) invalid();
    const amount = amountToMinorUnits(Number(raw), currency);
    if (!Number.isSafeInteger(amount)) invalid();
    days.set(date, amount);
  }
  return { currency, days };
}

async function savesReads(tx: Transaction): Promise<boolean> {
  const [table] = await tx.query<{ present: boolean }>("SELECT to_regclass('noticeos.revenue_reads') IS NOT NULL AS present");
  return table?.present === true;
}

/** The saved mappings, or null before the first save. A lock keeps them until the end of the write. */
async function savedRegister(tx: Transaction, lock: '' | ' FOR SHARE'): Promise<LaneRegister | null> {
  const [document] = await tx.query<{ body: string }>(
    `SELECT body::text AS body FROM noticeos.config_documents WHERE document_key = 'integrations'${lock}`);
  return document ? JSON.parse(document.body) as LaneRegister : null;
}

const uses = (register: LaneRegister, { asset, site }: Target) =>
  adSenseAssignments(register).some(row => row.asset === asset && row.site === site && !row.paused);

/** The product that uses the site now. One that is not collected, such as an
 * archived one, never saves the site's earnings, so it does not count. */
const userOf = (register: LaneRegister, eligible: ReadonlySet<string>, site: string) =>
  adSenseAssignments(register).find(row => row.site === site && !row.paused && eligible.has(row.asset))?.asset;

/** Saves the day each product stopped using a site it was read from, whether or
 * not the site can still be read. One that is not collected any more, such as
 * an archived one, has stopped too. Returns the sites to read one last time,
 * up to the day before. A read goes back 28 days or more: after one that is
 * newer, it leaves no day between them. After an older one the product may have
 * left long before that day, so the site is then read only where its earnings
 * go to the product that uses it now. A site the product still used today waits
 * for the next day's run, which also reads what it earned today. */
async function leaveSites(env: IngestEnv, eligible: ReadonlySet<string>, at: string): Promise<(Target & { leftOn: string })[]> {
  return env.STORE.write(async tx => {
    if (!await savesReads(tx)) return [];
    const register = await savedRegister(tx, ' FOR SHARE');
    if (!register) return [];
    // A site whose newest row is a last read is done with.
    const open = await tx.query<Target & { saved: boolean; leftOn: string; recent: boolean; earned: boolean }>(
      `WITH newest AS (
         SELECT DISTINCT ON (asset_id, account_ref) asset_id AS asset, account_ref AS site, last_day, left_on,
                MAX(read_at) FILTER (WHERE last_day IS NOT NULL) OVER (PARTITION BY asset_id, account_ref) AS last_read
           FROM noticeos.revenue_reads WHERE source = $1 ORDER BY asset_id, account_ref, read_at DESC
       )
       SELECT asset, site, left_on IS NOT NULL AS saved,
              COALESCE(left_on, ($2::timestamptz AT TIME ZONE s.time_zone)::date)::text AS "leftOn",
              last_read > $2::timestamptz - interval '28 days' AS recent,
              EXISTS (SELECT 1 FROM noticeos.revenue_observations o
                       WHERE o.source = $1 AND o.account_ref = site AND o.asset_id = asset) AS earned
         FROM newest JOIN noticeos_ref.revenue_sources s ON s.source = $1
        WHERE (left_on IS NULL OR last_day IS NULL)
          AND (last_read AT TIME ZONE s.time_zone)::date < ($2::timestamptz AT TIME ZONE s.time_zone)::date
        ORDER BY asset, site`, [ADSENSE_REVENUE_SOURCE, at]);
    const unused = open.filter(target => !eligible.has(target.asset) || !uses(register, target));
    for (const { asset, site, leftOn } of unused.filter(({ saved }) => !saved)) await tx.execute(
      `INSERT INTO noticeos.revenue_reads (workspace_id, asset_id, source, account_ref, read_at, left_on)
       VALUES ($1::uuid, $2, $3, $4, $5::timestamptz, $6::date) ON CONFLICT DO NOTHING`,
      [tx.workspaceId, asset, ADSENSE_REVENUE_SOURCE, site, at, leftOn]);
    return unused.filter(({ asset, site, recent, earned }) => eligible.has(asset) &&
      (recent || (!earned && userOf(register, eligible, site) !== undefined)));
  });
}

/** The product a site's earnings belong to: the one that has some already, or
 * else the one that uses the site now. */
async function siteOwner(tx: Transaction, register: LaneRegister, eligible: ReadonlySet<string>, site: string): Promise<string | undefined> {
  const [earned] = await tx.query<{ asset: string }>(
    'SELECT asset_id AS asset FROM noticeos.revenue_observations WHERE source = $1 AND account_ref = $2 LIMIT 1', [ADSENSE_REVENUE_SOURCE, site]);
  return earned?.asset ?? userOf(register, eligible, site);
}

/** The report's earnings, if it has any, and the days it was asked for. A last
 * read leaves earnings that are another product's to that product's own reads. */
async function persistRead(
  tx: Transaction, eligible: ReadonlySet<string>, target: Target, last: boolean, range: Window, report: Report | null, owner: string, at: string,
): Promise<void> {
  const register = await savedRegister(tx, ' FOR SHARE');
  if (last ? !register || uses(register, target) : register && !uses(register, target)) {
    throw new SignalError('adsense_mapping_changed', 'The AdSense mapping changed during collection.');
  }
  const earner = last ? await siteOwner(tx, register!, eligible, target.site) ?? target.asset : target.asset;
  if (report && earner === target.asset) await persistReport(tx, target, report, owner, at);
  if (await savesReads(tx)) await tx.execute(
    `INSERT INTO noticeos.revenue_reads (workspace_id, asset_id, source, account_ref, read_at, first_day, last_day, left_on)
     VALUES ($1::uuid, $2, $3, $4, $5::timestamptz, $6::date, $7::date, $8::date) ON CONFLICT DO NOTHING`,
    [tx.workspaceId, target.asset, ADSENSE_REVENUE_SOURCE, target.site, at, range.start, range.end, last ? calendarOffset(range.end, 1) : null]);
}

async function persistReport(tx: Transaction, target: Target, report: Report, owner: string, at: string): Promise<void> {
  const [other] = await tx.query(
    'SELECT 1 FROM noticeos.revenue_observations WHERE source = $1 AND account_ref = $2 AND asset_id <> $3 LIMIT 1',
    [ADSENSE_REVENUE_SOURCE, target.site, target.asset]);
  if (other) throw new SignalError('adsense_mapping_used', 'This AdSense site already has revenue assigned to another product.');

  await tx.execute(
    `INSERT INTO noticeos.revenue_observations
       (workspace_id, asset_id, source, account_ref, revenue_date, amount_minor, currency, run_ref, recorded_at)
     SELECT $1::uuid, $2, $3, $4, incoming.day, incoming.amount, $5, $6, $7::timestamptz
       FROM unnest($8::date[], $9::bigint[]) AS incoming(day, amount)
      WHERE NOT EXISTS (
        SELECT 1 FROM noticeos.current_revenue r WHERE r.asset_id = $2 AND r.source = $3 AND r.account_ref = $4
          AND r.revenue_date = incoming.day AND r.item_ref IS NULL AND r.currency = $5 AND r.amount_minor = incoming.amount)`,
    [tx.workspaceId, target.asset, ADSENSE_REVENUE_SOURCE, target.site, report.currency, owner, at,
      [...report.days.keys()], [...report.days.values()]]);
}

type Options = { laneRegister?: LaneRegister; assets?: string[]; fetchImpl?: typeof fetch; nowMs?: number };
type AdSenseRun = ScheduledRunResult & { sites: CollectNowSite[]; databaseUpdateRequired?: true };

export async function runAdSenseRevenue(env: IngestEnv, options: Options): Promise<AdSenseRun> {
  const eligible = new Set((await eligibleAssets(env)).map(({ asset }) => asset));
  const targets = adSenseAssignments(options.laneRegister ?? LANE_REGISTER).filter(({ asset, paused }) => eligible.has(asset) && !paused);
  const requested = options.assets ? new Set(options.assets) : null;
  const selected = targets.filter(({ asset }) => requested === null || requested.has(asset));
  const now = options.nowMs ?? Date.now();
  const at = new Date(now).toISOString();
  // Collect now can follow a change at once, before the day it was made on is
  // over: the scheduled run finds it. Dated before this run's reads: a last
  // read that works then replaces it.
  const leaving = requested ? [] : await leaveSites(env, eligible, new Date(now - 1).toISOString());
  const unmapped: AdSenseRun = { outcome: 'skipped', detail: 'No products are mapped to AdSense.', sites: [] };
  if (selected.length === 0 && leaving.length === 0) return unmapped;

  const credential = await resolveCredential(env, 'adsense', 'store-only');
  if (credential.source !== 'store') return { outcome: 'skipped', detail: 'AdSense is disconnected.', sites: [] };
  const health = await tryHealthConnection(env, 'adsense', credential);
  const fetchImpl = options.fetchImpl ?? fetch;
  const [source] = await env.STORE.read(tx => tx.query<{ time_zone: string }>(
    'SELECT time_zone FROM noticeos_ref.revenue_sources WHERE source = $1', [ADSENSE_REVENUE_SOURCE]));
  if (!source) return {
    outcome: 'failed', detail: 'The AdSense revenue source requires a database update.',
    sites: [], databaseUpdateRequired: true,
  };
  const range = reportWindow(now, source.time_zone);
  let token: string;
  try {
    token = await accessToken(env, credential.fields, fetchImpl);
  } catch (error) {
    if (selected.length === 0) return unmapped;
    const code = failureCode(error);
    for (const target of selected) await observeIntegration(env, health, {
      capability: ADSENSE_REVENUE_CAPABILITY, asset: target.asset, target: target.site, observedAt: at, ok: false, code,
    });
    return { outcome: 'failed', detail: `${selected.length} AdSense reports failed: authorization failed.`,
      sites: selected.map(({ asset }) => ({ asset, outcome: 'failed', code })) };
  }

  const duplicates = new Set<string>();
  const seen = new Set<string>();
  for (const { site } of targets) {
    if (seen.has(site)) duplicates.add(site);
    seen.add(site);
  }
  const read = async (target: Target, window: Window, last: boolean): Promise<'collected' | 'unpublished' | 'in-flight' | 'connection-changed'> => {
    const lease = `adsense:${target.site}`;
    const owner = crypto.randomUUID();
    const started = Date.now();
    if (!await claimLease(env.STORE, { key: lease, owner, nowMs: started, expiresAtMs: started + 60_000 })) return 'in-flight';
    try {
      const report = await siteReport(target, window, token, fetchImpl);
      const published = await publishCurrentIntegration(env, 'adsense', credential, lease, owner,
        tx => persistRead(tx, eligible, target, last, window, report, owner, at));
      return !published ? 'connection-changed' : report ? 'collected' : 'unpublished';
    } finally {
      await releaseLease(env.STORE, lease, owner);
    }
  };

  // The next run tries a failed one again, up to the same day: what the site
  // earned from then on is not the product's.
  for (const { leftOn, ...target } of leaving) {
    const window = { start: range.start, end: calendarOffset(leftOn, -1) };
    if (window.end >= window.start) await read(target, window, true).catch((error: unknown) =>
      console.warn(JSON.stringify({ event: 'adsense_last_read_failed', asset: target.asset, code: failureCode(error) })));
  }
  if (selected.length === 0) return unmapped;

  const sites: CollectNowSite[] = [];
  for (const target of selected) {
    const { asset, site } = target;
    let outcome: CollectNowSite['outcome'] = 'skipped';
    let code: string | null = null;
    try {
      if (duplicates.has(site)) throw new SignalError('adsense_mapping_duplicate', 'Assign an AdSense site to one product.');
      const result = await read(target, range, false);
      if (result === 'collected') outcome = result;
      else code = result;
    } catch (error) {
      outcome = 'failed';
      code = failureCode(error);
    }
    // A valid answer with no rows is a completed read of a site that earned
    // nothing: without it the working connection would turn overdue.
    const completed = outcome === 'collected' || code === 'unpublished';
    if (completed || outcome === 'failed') await observeIntegration(env, health, {
      capability: ADSENSE_REVENUE_CAPABILITY, asset, target: site, observedAt: at, ok: completed, code: completed ? null : code,
    });
    sites.push({ asset, outcome, code });
  }
  const failed = sites.filter(site => site.outcome === 'failed').length;
  const collected = sites.filter(site => site.outcome === 'collected').length;
  return {
    outcome: failed ? 'failed' : collected ? 'ran' : 'skipped',
    detail: `${collected} AdSense reports collected${failed ? `, ${failed} failed` : ''}.`,
    sites,
  };
}
