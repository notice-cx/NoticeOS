// The daily DataForSEO recovery on the hosted path: a past date whose saved
// responses are missing or unconfirmed is recorded once and left alone, a
// failure that proves nothing about them is retried, and the next weekly run
// buys every due panel as before. When the past dates cannot be looked up at
// all, that day has no repairs and the panels an outage left owed are still
// collected, except one already paid for. Every provider call is the fixture's.
import { env } from 'cloudflare:test';
import { DATAFORSEO_CHECKPOINT_UNREADABLE, DATAFORSEO_UNRECOVERABLE_ERROR, SERP_PANEL_QUERY_LIMIT } from '@noticeos/contract';
import type { WorkspaceStore } from '@noticeos/postgres';
import { beforeEach, expect, it, vi } from 'vitest';
import { DATAFORSEO_CHECKPOINT_PREFIX, type DataForSeoCollection, type SerpPanelConfig } from '../src/dataforseo-dumps.js';
import { forgetConfigCache, seedConfigDocuments } from '../src/config-store.js';
import { putCredential, resolveCredential } from '../src/credentials.js';
import { EGRESS_BEACONS, openEgressLaneRecord } from '../src/egress.js';
import { LOCAL_STORE_FAILED } from '../src/signal-dumps.js';
import { asOwner, cutUplink, emptyTables, pgRows } from './helpers.js';
import { providerFetch, refusingMarks, resetWithFernsLaunched, SERP_PATH, withoutPlans } from './dataforseo-dumps-fixture';
import { runCustomerDataForSeo, runDataForSeoDumps, runDataForSeoRecovery } from './panel-asked-live';

/** Its Dec 21 panel was cut off on the standalone OS before the move. */
const CUT = 'meadow.example';
/** Collected exactly 7 days before the next weekly run. */
const FRESH = 'northwind.example';
/** Last collected two weeks before it. */
const MISSED = 'acorn.example';
const PANEL = { assets: {
  [CUT]: { queries: ['my plume', 'meadow meal plan'] },
  [FRESH]: { queries: ['northwind route'] },
  [MISSED]: { queries: ['acorn cap'] },
} };
const UNREBUILDABLE = 'The original report cannot be reconstructed from confirmed saved responses.';
const at = (iso: string) => Date.parse(iso);
const families = (...assets: string[]) => new Map(assets.map(asset => [asset, ['serp-panel']]));
const panelCalls = (calls: { url: string }[]) => calls.filter(call => call.url.endsWith(SERP_PATH)).length;
const nothingToDo = { attempted: 0, failed: 0, costUsd: 0, outcomes: [] };

beforeEach(async () => {
  await resetWithFernsLaunched();
  await emptyTables(['config_documents']);
  forgetConfigCache();
});

function offline() {
  return vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('This suite makes no network request'));
}

/** Standalone weekly runs: they save responses without the hosted path's price
 * confirmation, and Dec 21 stops partway through CUT's panel. */
async function standaloneHistory() {
  const standalone = { login: 'fixture-login', password: 'fixture-password', retryBackoffMs: [] as number[], serpPanelConfig: PANEL };
  expect(await runDataForSeoDumps(env, { ...standalone, nowMs: at('2026-12-14T12:45:00Z'), fetchImpl: providerFetch().fetchImpl,
    scheduledAssets: families(MISSED, FRESH) })).toMatchObject({ succeeded: 2, failed: 0 });
  const provider = providerFetch();
  const cutOff = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const [task] = typeof init?.body === 'string' ? JSON.parse(init.body) as { keyword?: string }[] : [];
    // About the search itself, so that no daily recovery goes on with the panel.
    if (task?.keyword === 'meadow meal plan') return Response.json({ status_code: 40501, status_message: 'Invalid Field: keyword.', cost: 0, tasks: [] });
    return provider.fetchImpl(input, init);
  }) as typeof fetch;
  expect(await runDataForSeoDumps(env, { ...standalone, nowMs: at('2026-12-21T12:45:00Z'), fetchImpl: cutOff,
    scheduledAssets: families(CUT, FRESH) })).toMatchObject({ succeeded: 1, failed: 1 });
}

async function hostedRunner(report = 'serp-panel', panel: SerpPanelConfig = PANEL, osTimeZone = 'UTC') {
  const customer = { ...env, NOTICEOS_WORKSPACE_PROFILE: 'hosted' };
  expect((await seedConfigDocuments(env, { documents: {
    'config/constants.json': { monthly_caps: { data_usd: 25 }, os_time_zone: osTimeZone, flag_defaults: {} }, 'config/serp-panel.json': panel,
  }, actor: 'config:seed' }, at('2026-12-14T00:00:00Z'))).ok).toBe(true);
  expect(await putCredential(customer, { provider: 'dataforseo',
    fields: { DATAFORSEO_LOGIN: 'fixture-login', DATAFORSEO_PASSWORD: 'fixture-password' } })).toMatchObject({ ok: true });
  const { connectionId, secretVersion } = await resolveCredential(customer, 'dataforseo', 'store-only');
  const approval = { workspaceId: await env.STORE.workspaceId(), connectionId: connectionId!, secretVersion: secretVersion!,
    assets: [CUT, FRESH, MISSED].map(asset => ({ asset, families: [report] })), approvedMonthlyCapUsd: 25, weekly: true, recovery: true };
  return (job: 'dataforseo' | 'dataforseo-recovery', iso: string, fetchImpl: typeof fetch, STORE: WorkspaceStore = env.STORE,
    signal = new AbortController().signal, collection?: DataForSeoCollection) =>
    runCustomerDataForSeo({ ...customer, STORE }, { approval, job, signal, authorizePurchase: async () => undefined, ...(collection ? { collection } : {}) },
      { fetchImpl, nowMs: at(iso) });
}

/** CUT's Dec 21 attempts with this code and message, in run order. */
async function dec21Rows(errorCode: string) {
  return pgRows<{ message: string; finished: string }>(`SELECT error_message AS message, finished_at::text AS finished
    FROM noticeos.archive_runs WHERE asset_id=$1 AND report='serp-panel' AND report_date='2026-12-21' AND error_code=$2
    ORDER BY run_seq`, [CUT, errorCode]);
}

/** One row per day exactly as a build that retried every day wrote it. */
async function olderBuildRows(message: string, days: string[]) {
  const values = days.map(day => `('${day}')`).join(',');
  await asOwner(`INSERT INTO noticeos.archive_runs (workspace_id,run_id,asset_id,integration,report,credential_ref,property_ref,
      report_date,requested_at,finished_at,status,data_state,schema_version,provider_rows,request_count,provider_truncated,
      error_code,error_message,cost_usd,cost_state)
    SELECT r.workspace_id,'older-build-'||v.day,r.asset_id,r.integration,r.report,r.credential_ref,r.property_ref,r.report_date,
      (v.day||'T12:15:00Z')::timestamptz,(v.day||'T12:19:59Z')::timestamptz,'error','provider-snapshot',1,0,0,false,
      '${DATAFORSEO_UNRECOVERABLE_ERROR}','${message}',0,'reported'
    FROM (SELECT * FROM noticeos.archive_runs WHERE asset_id='${CUT}' AND report='serp-panel' AND report_date='2026-12-21' LIMIT 1) r
    CROSS JOIN (VALUES ${values}) v(day);`);
}

it.each(['found by this build', 'already recorded by an older build'] as const)(
  'a date it cannot rebuild, %s, is left alone and the next weekly run buys every due panel', async (history) => {
    const network = offline();
    try {
      await standaloneHistory();
      const run = await hostedRunner();
      const recovery = providerFetch();
      if (history === 'found by this build') {
        expect(await run('dataforseo-recovery', '2026-12-23T12:15:00Z', recovery.fetchImpl)).toMatchObject({ attempted: 1, failed: 1,
          costUsd: 0, outcomes: [{ asset: CUT, reportDate: '2026-12-21', errorCode: DATAFORSEO_UNRECOVERABLE_ERROR }] });
      } else {
        await olderBuildRows(UNREBUILDABLE, ['2026-12-23', '2026-12-24']);
      }
      const recorded = (await dec21Rows(DATAFORSEO_UNRECOVERABLE_ERROR)).length;
      expect(recorded).toBeGreaterThan(0);
      expect(await run('dataforseo-recovery', '2026-12-25T12:15:00Z', recovery.fetchImpl)).toMatchObject(nothingToDo);

      const weekly = providerFetch();
      const monday = await run('dataforseo', '2026-12-28T12:45:00Z', weekly.fetchImpl);
      expect(monday).toMatchObject({ attempted: 3, succeeded: 3, failed: 0 });
      expect(monday.outcomes.every(outcome => outcome.reportDate === '2026-12-28')).toBe(true);
      // 2 + 1 + 1 queries on 2 devices, nothing reused from Dec 21.
      expect(panelCalls(weekly.calls)).toBe(8);
      expect(monday.costUsd).toBeCloseTo(8 * 0.004);

      // Past the 7 days in which the standalone charges still point at Dec 21.
      for (const day of ['2026-12-29', '2027-01-04']) {
        expect(await run('dataforseo-recovery', `${day}T12:15:00Z`, recovery.fetchImpl)).toMatchObject(nothingToDo);
      }
      expect(panelCalls(recovery.calls)).toBe(0);
      // Nothing about Dec 21 is written after Monday's collection.
      expect(await dec21Rows(DATAFORSEO_UNRECOVERABLE_ERROR)).toHaveLength(recorded);
      expect(network).not.toHaveBeenCalled();
    } finally { network.mockRestore(); }
  });

/** The hosted run pays for CUT's panel of Dec 21 and then loses its archive. */
async function lostHostedArchive(run: Awaited<ReturnType<typeof hostedRunner>>, fetchImpl = providerFetch().fetchImpl,
  job: 'dataforseo' | 'dataforseo-recovery' = 'dataforseo', iso = '2026-12-21T12:45:00Z') {
  await withoutArchive(() => run(job, iso, fetchImpl));
}

/** Runs a collection that can save CUT's answers but not store its report. */
async function withoutArchive(collect: () => ReturnType<Awaited<ReturnType<typeof hostedRunner>>>, errorCode: string = LOCAL_STORE_FAILED) {
  const put = env.RAW_SIGNALS.put.bind(env.RAW_SIGNALS);
  const lost = vi.spyOn(env.RAW_SIGNALS, 'put').mockImplementation((key, value, options) => {
    if (key.includes(`/${CUT}/`) && !key.includes(DATAFORSEO_CHECKPOINT_PREFIX + '/')) throw new Error('Synthetic archive write failure');
    return put(key, value, options);
  });
  try {
    expect((await collect()).outcomes.find(outcome => outcome.asset === CUT)).toMatchObject({ errorCode });
  } finally { lost.mockRestore(); }
}

it.each(['a failed read of a saved response', 'a failed read of its body', 'a database failure',
  'an older build’s record of a failed read'] as const)(
  'retries the next day after %s and rebuilds the lost archive at no cost', async (failure) => {
    const network = offline();
    try {
      const run = await hostedRunner();
      await lostHostedArchive(run);
      const recovery = providerFetch();
      if (failure === 'an older build’s record of a failed read') {
        await olderBuildRows(DATAFORSEO_CHECKPOINT_UNREADABLE, ['2026-12-23']);
      } else {
        const get = env.RAW_SIGNALS.get.bind(env.RAW_SIGNALS);
        const unreadableBody = (saved: R2ObjectBody | null) => saved && new Proxy(saved, { get: (object, name) =>
          name === 'text' ? () => Promise.reject(new Error('Synthetic body read failure')) : Reflect.get(object, name, object) });
        const failingRead = failure === 'a failed read of a saved response'
          ? () => Promise.reject(new Error('Synthetic storage read failure'))
          : failure === 'a failed read of its body' ? (key: string) => get(key).then(unreadableBody) : null;
        // The dates to repair are found before the first saved answer is read.
        let repairing = false;
        const reads = vi.spyOn(env.RAW_SIGNALS, 'get').mockImplementation((key, options) => {
          repairing ||= key.includes(DATAFORSEO_CHECKPOINT_PREFIX + '/');
          return failingRead && key.includes(DATAFORSEO_CHECKPOINT_PREFIX + '/') ? failingRead(key) : get(key, options);
        });
        const store: WorkspaceStore = { ...env.STORE, read: work => env.STORE.read(tx => work({ workspaceId: tx.workspaceId,
          execute: (sql, params) => tx.execute(sql, params),
          query: (sql, params) => repairing && sql.includes('request_key=ANY($2') ? Promise.reject(new Error('Synthetic database failure')) : tx.query(sql, params),
        })) };
        try {
          expect(await run('dataforseo-recovery', '2026-12-23T12:15:00Z', recovery.fetchImpl, failingRead ? env.STORE : store)).toMatchObject({
            attempted: 1, failed: 1, costUsd: 0, outcomes: [{ asset: CUT, reportDate: '2026-12-21', errorCode: LOCAL_STORE_FAILED }] });
        } finally { reads.mockRestore(); }
      }
      expect(await run('dataforseo-recovery', '2026-12-24T12:15:00Z', recovery.fetchImpl)).toMatchObject({ attempted: 1, succeeded: 1,
        failed: 0, costUsd: 0, outcomes: [{ asset: CUT, reportDate: '2026-12-21', status: 'success' }] });
      expect(panelCalls(recovery.calls)).toBe(0);
      expect(network).not.toHaveBeenCalled();
    } finally { network.mockRestore(); }
  });

it('never stores a saved response labelled for another workspace, and restores the others once as an incomplete report', async () => {
  const network = offline();
  try {
    const run = await hostedRunner();
    await lostHostedArchive(run);
    const prefix = `workspaces/${await env.STORE.workspaceId()}/${DATAFORSEO_CHECKPOINT_PREFIX}/${CUT}/2026-12-21/serp-panel/`;
    const key = (await env.RAW_SIGNALS.list({ prefix })).objects[0]!.key;
    const saved = (await env.RAW_SIGNALS.get(key))!;
    const body = await saved.text();
    await env.RAW_SIGNALS.put(key, body, { customMetadata: { ...saved.customMetadata, workspaceId: crypto.randomUUID() } });
    const recovery = providerFetch();
    expect(await run('dataforseo-recovery', '2026-12-23T12:15:00Z', recovery.fetchImpl)).toMatchObject({ attempted: 1, succeeded: 1, costUsd: 0,
      outcomes: [{ asset: CUT, reportDate: '2026-12-21', status: 'success' }] });
    expect((await cutReports()).slice(-2)).toEqual(incomplete('2026-12-21', 3));
    await env.RAW_SIGNALS.put(key, body, { customMetadata: saved.customMetadata });
    expect(await run('dataforseo-recovery', '2026-12-24T12:15:00Z', recovery.fetchImpl)).toMatchObject(nothingToDo);
    expect(panelCalls(recovery.calls)).toBe(0);
    expect(network).not.toHaveBeenCalled();
  } finally { network.mockRestore(); }
});

/** The connection drops for these properties' panels, and no reference site answers. */
const outageFor = (...assets: string[]) => reportOutage('serp-panel', assets);
function reportOutage(report: string, assets: string[]): typeof fetch {
  const provider = providerFetch();
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if ((EGRESS_BEACONS as readonly string[]).includes(url)
      || assets.some(asset => String(init?.body).includes(`${asset}:${report}`))) throw new TypeError('Synthetic lost connection');
    return provider.fetchImpl(input, init);
  }) as typeof fetch;
}

/** Frees what an outage's one lost search holds, as when the connection was gone
 * before the first search. DataForSEO may have billed a lost one, so it is not sent again. */
const nothingWasSent = () => asOwner('DELETE FROM noticeos.dataforseo_request_charges WHERE NOT provider_completed');

function connected() {
  const provider = providerFetch();
  return { calls: provider.calls, fetchImpl: cutUplink(provider.fetchImpl, { beaconUp: true, through: () => true }) };
}

const owedPanels = async () => (await openEgressLaneRecord(env, 'dataforseo'))?.parts ?? null;
const rejectingQueries = (matches: (sql: string) => boolean): WorkspaceStore => ({ ...env.STORE,
  read: work => env.STORE.read(tx => work({ workspaceId: tx.workspaceId, execute: (sql, params) => tx.execute(sql, params),
    query: (sql, params) => matches(sql) ? Promise.reject(new Error('Synthetic database failure at db.internal.example')) : tx.query(sql, params) })) });
const repairDates = (sql: string) => sql.includes('paid_dates');
/** The days with a purchase, read for the second time: after the dates to repair were looked for. */
const paidRequests = () => { let read = 0; return (sql: string) => sql.includes('provider_completed OR provider_cost_usd IS NULL') && ++read > 1; };

it.each(['the storage listing', 'the read of dates to repair'] as const)(
  'still collects the owed panel, and repairs nothing that day, when %s fails', async (failure) => {
    const network = offline();
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const run = await hostedRunner();
      await lostHostedArchive(run, outageFor(MISSED));
      await nothingWasSent();
      expect(await owedPanels()).toEqual({ [MISSED]: ['serp-panel'] });
      const recovery = connected();
      const list = failure === 'the storage listing'
        ? vi.spyOn(env.RAW_SIGNALS, 'list').mockRejectedValue(new Error('Synthetic listing failure at storage.internal.example')) : null;
      try {
        const wednesday = await run('dataforseo-recovery', '2026-12-23T12:15:00Z', recovery.fetchImpl,
          list ? env.STORE : rejectingQueries(repairDates));
        expect(wednesday).toMatchObject({ attempted: 1, succeeded: 1, failed: 0, repairDiscoveryFailed: true,
          outcomes: [{ asset: MISSED, reportDate: '2026-12-21', status: 'success' }] });
        if (list) expect(list).toHaveBeenCalled();
      } finally { list?.mockRestore(); }
      expect(panelCalls(recovery.calls)).toBe(2);
      expect(await owedPanels()).toBeNull();
      // Only the row Dec 21's own run wrote.
      expect(await dec21Rows(LOCAL_STORE_FAILED)).toHaveLength(1);
      expect(warnings.mock.calls.flat().filter(line => String(line).includes('dataforseo')))
        .toEqual([JSON.stringify({ event: 'dataforseo_repair_discovery_failed', code: 'request_failed' })]);
      expect(JSON.stringify(warnings.mock.calls)).not.toContain('internal.example');

      const thursday = await run('dataforseo-recovery', '2026-12-24T12:15:00Z', recovery.fetchImpl);
      expect(thursday).toMatchObject({ attempted: 1, succeeded: 1, costUsd: 0,
        outcomes: [{ asset: CUT, reportDate: '2026-12-21', status: 'success' }] });
      expect(thursday.repairDiscoveryFailed).toBeUndefined();
      expect(panelCalls(recovery.calls)).toBe(2);
      expect(network).not.toHaveBeenCalled();
    } finally { warnings.mockRestore(); network.mockRestore(); }
  });

/** Leaves CUT's and MISSED's report owed, and CUT's paid for by Tuesday's
 * recovery, which is stopped before it is archived. A killed one records nothing after that. */
async function paidButNotArchived(run: Awaited<ReturnType<typeof hostedRunner>>, { report = 'serp-panel', killed = false, monday = '2026-12-21',
  paidOn = '2026-12-22', job = 'dataforseo-recovery' as 'dataforseo' | 'dataforseo-recovery' } = {}) {
  await run('dataforseo', `${monday}T12:45:00Z`, reportOutage(report, [CUT, MISSED]));
  await nothingWasSent();
  expect(await owedPanels()).toEqual({ [CUT]: [report], [MISSED]: [report] });

  const stopped = new AbortController();
  const put = env.RAW_SIGNALS.put.bind(env.RAW_SIGNALS);
  const lost = vi.spyOn(env.RAW_SIGNALS, 'put').mockImplementation((key, value, options) => {
    if (key.includes(DATAFORSEO_CHECKPOINT_PREFIX + '/')) return put(key, value, options);
    stopped.abort();
    throw new Error('Synthetic archive write failure');
  });
  const tuesday = connected();
  const store: WorkspaceStore = { ...env.STORE, write: work =>
    killed && stopped.signal.aborted ? Promise.reject(new Error('Synthetic killed process')) : env.STORE.write(work) };
  try {
    await expect(run(job, `${paidOn}T12:15:00Z`, tuesday.fetchImpl, store, stopped.signal))
      .rejects.toMatchObject(killed ? { message: 'Synthetic killed process' } : { name: 'AbortError' });
  } finally { lost.mockRestore(); }
  expect(tuesday.calls.length).toBeGreaterThan(0);
  if (report === 'serp-panel') expect(panelCalls(tuesday.calls)).toBe(4);
}

it.each(['in one part', 'in a later part'] as const)(
  'collects an owed panel from its paid responses %s when the listing failed, and buys none of it again', async (when) => {
    const network = offline();
    try {
      const run = await hostedRunner();
      await paidButNotArchived(run);

      const recovery = connected();
      const wednesday = (part: number, stopAtMs: number) => run('dataforseo-recovery', '2026-12-23T12:15:00Z', recovery.fetchImpl, env.STORE,
        undefined, { dueAt: '2026-12-23T12:15:00.000Z', part, stopAtMs, closing: false });
      const both = { attempted: 2, succeeded: 2, unfinished: 0, outcomes: [
        { asset: CUT, reportDate: '2026-12-21', status: 'success', costUsd: 0 }, { asset: MISSED, reportDate: '2026-12-21', status: 'success' }] };
      const list = vi.spyOn(env.RAW_SIGNALS, 'list').mockRejectedValue(new Error('Synthetic listing failure'));
      try {
        expect(await wednesday(1, when === 'in one part' ? Infinity : 0)).toMatchObject({ repairDiscoveryFailed: true,
          ...(when === 'in one part' ? both : { attempted: 0, unfinished: 2 }) });
      } finally { list.mockRestore(); }
      if (when === 'in a later part') expect(await wednesday(2, Infinity)).toMatchObject(both);
      expect(panelCalls(recovery.calls)).toBe(2);
      expect(await owedPanels()).toBeNull();
      expect(network).not.toHaveBeenCalled();
    } finally { network.mockRestore(); }
  });

it.each(['in one part', 'in a later part'] as const)(
  'does not buy an owed panel again %s when a person paid for it on a day since and the listing fails', async (when) => {
    const network = offline();
    try {
      const run = await hostedRunner();
      await paidButNotArchived(run, { job: 'dataforseo' });
      const recovery = connected();
      const wednesday = (part: number, stopAtMs: number) => run('dataforseo-recovery', '2026-12-23T12:15:00Z', recovery.fetchImpl, env.STORE,
        undefined, { dueAt: '2026-12-23T12:15:00.000Z', part, stopAtMs, closing: false });
      const list = vi.spyOn(env.RAW_SIGNALS, 'list').mockRejectedValue(new Error('Synthetic listing failure'));
      try {
        if (when === 'in a later part') expect(await wednesday(1, 0)).toMatchObject({ attempted: 0, unfinished: 2, repairDiscoveryFailed: true });
        expect(await wednesday(when === 'in one part' ? 1 : 2, Infinity)).toMatchObject({ attempted: 1, unfinished: 1, backOff: true,
          repairDiscoveryFailed: true, outcomes: [{ asset: MISSED }] });
      } finally { list.mockRestore(); }
      // The storage works again: the answers are there, so the panel waits for its repair.
      expect(await wednesday(3, Infinity)).toMatchObject({ attempted: 0, unfinished: 0, repairDiscoveryFailed: true });
      expect(await owedPanels()).toEqual({ [CUT]: ['serp-panel'] });
      expect(await run('dataforseo-recovery', '2026-12-24T12:15:00Z', recovery.fetchImpl)).toMatchObject({ attempted: 1, succeeded: 1, costUsd: 0,
        outcomes: [{ asset: CUT, reportDate: '2026-12-22', status: 'success' }] });
      expect(panelCalls(recovery.calls)).toBe(2);
      expect(await owedPanels()).toBeNull();
      expect(network).not.toHaveBeenCalled();
    } finally { network.mockRestore(); }
  });

it('does not buy a panel owed for a week again when a term of it had ended by the workspace’s own day', async () => {
  const network = offline();
  try {
    // Tuesday's recovery runs at 01:15 on Dec 23 in Auckland, so it leaves the
    // ended term out of the report it pays for under Dec 22.
    const run = await hostedRunner('serp-panel', { assets: { ...PANEL.assets,
      [CUT]: { queries: [...PANEL.assets[CUT].queries, { query: 'meadow parking', until: '2026-12-22' }] } } }, 'Pacific/Auckland');
    await paidButNotArchived(run, { monday: '2026-12-14' });

    const recovery = connected();
    expect(await run('dataforseo-recovery', '2026-12-23T12:15:00Z', recovery.fetchImpl, rejectingQueries(repairDates)))
      .toMatchObject({ attempted: 1, repairDiscoveryFailed: true, outcomes: [{ asset: MISSED }] });
    expect(await owedPanels()).toEqual({ [CUT]: ['serp-panel'] });
    expect(await run('dataforseo-recovery', '2026-12-24T12:15:00Z', recovery.fetchImpl)).toMatchObject({ attempted: 1, succeeded: 1,
      costUsd: 0, outcomes: [{ asset: CUT, reportDate: '2026-12-22', status: 'success' }] });
    expect(panelCalls(recovery.calls)).toBe(2);
    expect(network).not.toHaveBeenCalled();
  } finally { network.mockRestore(); }
});

it.each([
  ['2026-12-31', 'its failure is on record', 1],
  ['2026-12-29', 'nothing is on record', 1],
  ['2026-12-30', 'nothing is on record', 2],
  ['2026-12-29', 'nothing is on record and it was paid for a day later', 1],
  ['2026-12-29', 'nothing is on record and an outage on Dec 28 left it owed for that day', 1],
  ['2026-12-30', 'nothing is on record and an outage on Dec 28 left it owed for that day', 2],
] as const)('holds a monthly report paid for on Dec 22 back only while a repair can still find it: on %s, when %s, it attempts %i',
  async (day, record, attempted) => {
    const network = offline();
    try {
      const run = await hostedRunner('serp-competitors');
      const recorded = record === 'its failure is on record';
      await paidButNotArchived(run, { report: 'serp-competitors', killed: !recorded });
      expect(await pgRows(`SELECT error_code FROM noticeos.archive_runs WHERE asset_id='${CUT}' AND report_date='2026-12-21'`))
        .toHaveLength(recorded ? 1 : 0);
      if (record.endsWith('a day later')) {
        await asOwner("UPDATE noticeos.dataforseo_request_charges SET reserved_at = reserved_at + interval '1 day'");
      }
      if (record.includes('an outage on Dec 28')) {
        await run('dataforseo', '2026-12-28T12:45:00Z', reportOutage('serp-competitors', [CUT, MISSED]), rejectingQueries(repairDates));
        await nothingWasSent();
      }
      const recovery = connected();
      // The report was due on Dec 21, so after a week it is asked for under a new date.
      // The search for repairs fails, so only the purchase check knows of the old one.
      expect(await run('dataforseo-recovery', `${day}T12:15:00Z`, recovery.fetchImpl, rejectingQueries(repairDates)))
        .toMatchObject({ attempted, succeeded: attempted });
      expect(await owedPanels()).toEqual(attempted === 1 ? { [CUT]: ['serp-competitors'] } : null);
      expect(network).not.toHaveBeenCalled();
    } finally { network.mockRestore(); }
  });

it('archives an owed panel with the paid responses that are still saved, and buys the others with the next weekly run', async () => {
  const network = offline();
  try {
    const run = await hostedRunner();
    await paidButNotArchived(run);
    const saved = await env.RAW_SIGNALS.list();
    const lost = saved.objects.map(object => object.key).filter(key => key.includes(`${CUT}/2026-12-21/`) && key.includes(DATAFORSEO_CHECKPOINT_PREFIX));
    expect(lost).toHaveLength(4);
    await env.RAW_SIGNALS.delete(lost.slice(1));

    const recovery = connected();
    const wednesday = (part: number, stopAtMs: number) => run('dataforseo-recovery', '2026-12-23T12:15:00Z', recovery.fetchImpl, env.STORE,
      undefined, { dueAt: '2026-12-23T12:15:00.000Z', part, stopAtMs, closing: false });
    expect(await wednesday(1, 0)).toMatchObject({ attempted: 0, unfinished: 2 });
    expect(await wednesday(2, Infinity)).toMatchObject({ attempted: 2, succeeded: 2, unfinished: 0, outcomes: [{ asset: CUT }, { asset: MISSED }] });
    // Only MISSED's: CUT's searches were paid for under the same date.
    expect(panelCalls(recovery.calls)).toBe(2);
    expect(await owedPanels()).toBeNull();
    expect(await pgRows(`SELECT status, request_count::int AS searches, error_message AS message FROM noticeos.archive_runs
      WHERE asset_id=$1 AND report='serp-panel' AND report_date='2026-12-21' AND requested_at='2026-12-23T12:15:00Z' ORDER BY run_seq`, [CUT]))
      .toMatchObject([{ status: 'success', searches: 1 }, { status: 'error', message: expect.stringMatching(/^3 of 4 calls unanswered · 1 answered/u) }]);

    const monday = await run('dataforseo', '2026-12-28T12:45:00Z', connected().fetchImpl);
    expect(monday.outcomes).toContainEqual(expect.objectContaining({ asset: CUT, reportDate: '2026-12-28', status: 'success' }));
    expect(network).not.toHaveBeenCalled();
  } finally { network.mockRestore(); }
});

it.each(['the run is cancelled', 'another run takes the lane', 'paid requests cannot be checked either'] as const)(
  'stops with nothing bought or repaired when the listing fails and %s', async (reason) => {
    const network = offline();
    const successor = providerFetch();
    try {
      const run = await hostedRunner();
      await lostHostedArchive(run, outageFor(MISSED));
      const controller = new AbortController();
      const list = vi.spyOn(env.RAW_SIGNALS, 'list').mockImplementation(async () => {
        if (reason === 'the run is cancelled') controller.abort();
        if (reason === 'another run takes the lane') {
          expect(await runDataForSeoDumps(env, { nowMs: at('2026-12-23T12:31:00Z'), login: 'fixture-login', password: 'fixture-password',
            retryBackoffMs: [], serpPanelConfig: PANEL, fetchImpl: successor.fetchImpl,
            scope: { asset: FRESH, families: ['backlinks-summary'] } })).toMatchObject({ succeeded: 1 });
        }
        throw new Error('Synthetic listing failure');
      });
      const recovery = connected();
      try {
        await expect(run('dataforseo-recovery', '2026-12-23T12:15:00Z', recovery.fetchImpl,
          reason === 'paid requests cannot be checked either' ? rejectingQueries(paidRequests()) : env.STORE, controller.signal))
          .rejects.toMatchObject({ 'the run is cancelled': { name: 'AbortError' },
            'another run takes the lane': { code: 'collection_superseded' },
            'paid requests cannot be checked either': { message: expect.stringContaining('Synthetic database failure') } }[reason]);
        expect(list).toHaveBeenCalled();
      } finally { list.mockRestore(); }
      expect(recovery.calls).toEqual([]);
      expect(await owedPanels()).toEqual({ [MISSED]: ['serp-panel'] });
      expect(await dec21Rows(LOCAL_STORE_FAILED)).toHaveLength(1);
      expect(network).not.toHaveBeenCalled();
    } finally { network.mockRestore(); }
  });

/** While `work` runs, no saved response of CUT's can be read. */
async function unreadable<T>(work: () => Promise<T>): Promise<T> {
  const get = env.RAW_SIGNALS.get.bind(env.RAW_SIGNALS);
  const reads = vi.spyOn(env.RAW_SIGNALS, 'get').mockImplementation(((key: string, options?: R2GetOptions) =>
    key.includes(`${DATAFORSEO_CHECKPOINT_PREFIX}/${CUT}/`) ? Promise.reject(new Error('Synthetic storage read failure')) : get(key, options)) as typeof get);
  try { return await work(); } finally { reads.mockRestore(); }
}

it.each([['serp-panel', '2026-12-23', '2026-12-24', '2026-12-22'], ['serp-competitors', '2026-12-29', '2026-12-30', '2026-12-22'],
  ['serp-competitors', '2026-12-26', '2026-12-27', '2026-12-25']] as const)(
  'buys an owed %s report no second time on %s while its paid response cannot be read, and restores it on %s, when it was paid for on %s', async (report, first, next, paidOn) => {
    const network = offline();
    try {
      const run = await hostedRunner(report);
      await paidButNotArchived(run, { report, paidOn, killed: paidOn === '2026-12-25' });
      const recovery = connected();
      const bought = () => recovery.calls.filter(call => String(call.task.tag).startsWith(`${CUT}:${report}`)).length;
      // A week after it was due, only the repair still looks for it. Before that it stays owed.
      expect(await unreadable(() => run('dataforseo-recovery', `${first}T12:15:00Z`, recovery.fetchImpl))).toMatchObject({ succeeded: 1,
        ...(first === '2026-12-29' ? { failed: 1 } : { failed: 0, repairDiscoveryFailed: true }) });
      // A killed run recorded no price, so the report it paid for carries it.
      expect(await run('dataforseo-recovery', `${next}T12:15:00Z`, recovery.fetchImpl)).toMatchObject({ attempted: 1, succeeded: 1,
        costUsd: paidOn === '2026-12-25' ? 0.011 : 0, outcomes: [{ asset: CUT, reportDate: '2026-12-21', status: 'success' }] });
      expect(bought()).toBe(0);
      expect(await run('dataforseo-recovery', '2026-12-31T12:15:00Z', recovery.fetchImpl)).toMatchObject(nothingToDo);
      expect(await owedPanels()).toBeNull();
      expect(network).not.toHaveBeenCalled();
    } finally { network.mockRestore(); }
  });

it.each(['its failure is on record', 'nothing is on record'] as const)('buys an owed monthly report again once its paid response is gone, when %s', async (record) => {
  const network = offline();
  try {
    const run = await hostedRunner('serp-competitors'), recorded = record === 'its failure is on record';
    await paidButNotArchived(run, { report: 'serp-competitors', killed: !recorded });
    const prefix = `workspaces/${await env.STORE.workspaceId()}/${DATAFORSEO_CHECKPOINT_PREFIX}/${CUT}/2026-12-21/`;
    const { objects } = await env.RAW_SIGNALS.list({ prefix });
    expect(objects).toHaveLength(1);
    await env.RAW_SIGNALS.delete(objects[0]!.key);
    expect((await run('dataforseo-recovery', '2026-12-29T12:15:00Z', connected().fetchImpl)).outcomes).toMatchObject([
      ...(recorded ? [{ asset: CUT, reportDate: '2026-12-21', errorCode: DATAFORSEO_UNRECOVERABLE_ERROR }] : []),
      { asset: CUT, reportDate: '2026-12-29', status: 'success' }, { asset: MISSED, reportDate: '2026-12-29', status: 'success' }]);
    expect(await owedPanels()).toBeNull();
    expect(network).not.toHaveBeenCalled();
  } finally { network.mockRestore(); }
});

it('repairs a panel collected two days late without the term that had ended by then', async () => {
  const network = offline();
  try {
    const run = await hostedRunner('serp-panel', { assets: { ...PANEL.assets,
      [CUT]: { queries: [...PANEL.assets[CUT].queries, { query: 'meadow parking', until: '2026-12-22' }] } } });
    await run('dataforseo', '2026-12-21T12:45:00Z', outageFor(CUT));
    await nothingWasSent();
    const late = connected();
    await lostHostedArchive(run, late.fetchImpl, 'dataforseo-recovery', '2026-12-23T12:15:00Z');
    expect(panelCalls(late.calls)).toBe(4);
    expect(await run('dataforseo-recovery', '2026-12-24T12:15:00Z', late.fetchImpl)).toMatchObject({ attempted: 1, succeeded: 1, costUsd: 0,
      outcomes: [{ asset: CUT, reportDate: '2026-12-21', status: 'success' }] });
    expect(panelCalls(late.calls)).toBe(4);
    expect(network).not.toHaveBeenCalled();
  } finally { network.mockRestore(); }
});

it('buys only the missing searches of a panel that a second outage cut off for days', async () => {
  const network = offline();
  try {
    const run = await hostedRunner();
    await run('dataforseo', '2026-12-21T12:45:00Z', outageFor(CUT));
    await nothingWasSent();
    const tuesday = connected(), lost = cutUplink(tuesday.fetchImpl);
    expect(await run('dataforseo-recovery', '2026-12-22T12:15:00Z',
      ((input, init) => (panelCalls(tuesday.calls) < 3 ? tuesday.fetchImpl : lost)(input, init)) as typeof fetch, env.STORE, undefined,
      { dueAt: '2026-12-22T12:15:00.000Z', part: 1, stopAtMs: Infinity, closing: false })).toMatchObject({ attempted: 0, unfinished: 1, backOff: true });
    await nothingWasSent();
    expect(panelCalls(tuesday.calls)).toBe(3);
    expect(await owedPanels()).toEqual({ [CUT]: ['serp-panel'] });

    const thursday = connected();
    expect(await run('dataforseo-recovery', '2026-12-24T12:15:00Z', thursday.fetchImpl)).toMatchObject({ attempted: 1, succeeded: 1, failed: 0,
      outcomes: [{ asset: CUT, reportDate: '2026-12-21', status: 'success' }] });
    expect(panelCalls(thursday.calls)).toBe(1);
    const searches = [...tuesday.calls, ...thursday.calls].filter(call => call.url.endsWith(SERP_PATH)).map(call => JSON.stringify(call.task));
    expect(new Set(searches).size).toBe(4);
    expect(await pgRows(`SELECT request_count::int AS searches FROM noticeos.archive_runs
      WHERE asset_id=$1 AND report='serp-panel' AND report_date='2026-12-21' AND status='success'`, [CUT])).toEqual([{ searches: 4 }]);
    expect(await owedPanels()).toBeNull();
    expect(await run('dataforseo-recovery', '2026-12-25T12:15:00Z', thursday.fetchImpl)).toMatchObject(nothingToDo);
    expect(network).not.toHaveBeenCalled();
  } finally { network.mockRestore(); }
});

it.each(['the read of a saved response', 'the read of its body'] as const)(
  'keeps a half-bought panel owed when %s fails, and the next run buys only the missing search', async (failure) => {
    const network = offline();
    try {
      const run = await hostedRunner();
      await run('dataforseo', '2026-12-21T12:45:00Z', outageFor(CUT));
      await nothingWasSent();
      const daily = (day: string, fetchImpl: typeof fetch) => run('dataforseo-recovery', `${day}T12:15:00Z`, fetchImpl, env.STORE, undefined,
        { dueAt: `${day}T12:15:00.000Z`, part: 1, stopAtMs: Infinity, closing: false });
      const tuesday = connected(), lost = cutUplink(tuesday.fetchImpl);
      expect(await daily('2026-12-22', ((input, init) => (panelCalls(tuesday.calls) < 3 ? tuesday.fetchImpl : lost)(input, init)) as typeof fetch))
        .toMatchObject({ attempted: 0, unfinished: 1 });
      await nothingWasSent();

      const get = env.RAW_SIGNALS.get.bind(env.RAW_SIGNALS);
      let failures = 0;
      const reads = vi.spyOn(env.RAW_SIGNALS, 'get').mockImplementation((async (key: string) => {
        if (failures > 0 || !key.includes(`${DATAFORSEO_CHECKPOINT_PREFIX}/${CUT}/`)) return get(key);
        failures += 1;
        if (failure === 'the read of a saved response') throw new Error('Synthetic storage read failure');
        return new Proxy((await get(key))!, { get: (object, name) =>
          name === 'text' ? () => Promise.reject(new Error('Synthetic body read failure')) : Reflect.get(object, name, object) });
      }) as typeof get);
      const wednesday = connected();
      // The run is marked failed, and its next part waits before it reads again.
      try { expect(await daily('2026-12-23', wednesday.fetchImpl)).toMatchObject({ attempted: 0, unfinished: 1, backOff: true, repairDiscoveryFailed: true }); }
      finally { reads.mockRestore(); }
      expect(failures).toBe(1);
      expect(panelCalls(wednesday.calls)).toBe(0);
      expect(await owedPanels()).toEqual({ [CUT]: ['serp-panel'] });

      const thursday = connected();
      expect(await daily('2026-12-24', thursday.fetchImpl)).toMatchObject({ attempted: 1, succeeded: 1, unfinished: 0,
        outcomes: [{ asset: CUT, reportDate: '2026-12-21', status: 'success' }] });
      const searches = [...tuesday.calls, ...thursday.calls].filter(call => call.url.endsWith(SERP_PATH)).map(call => JSON.stringify(call.task));
      expect([searches.length, new Set(searches).size]).toEqual([4, 4]);
      expect(await pgRows(`SELECT status, request_count::int AS searches, cost_usd::float AS cost FROM noticeos.archive_runs
        WHERE asset_id=$1 AND report='serp-panel'`, [CUT])).toEqual([{ status: 'success', searches: 4, cost: 0.016 }]);
      expect(await owedPanels()).toBeNull();
      expect(network).not.toHaveBeenCalled();
    } finally { network.mockRestore(); }
  });

it('records a panel whose saved response cannot be read when nothing comes back to it, and restores it the next day', async () => {
  const network = offline();
  try {
    const run = await hostedRunner();
    const monday = connected(), closing = { dueAt: '2026-12-21T12:45:00.000Z', stopAtMs: Infinity };
    const stopped = new AbortController(), put = env.RAW_SIGNALS.put.bind(env.RAW_SIGNALS);
    const lost = vi.spyOn(env.RAW_SIGNALS, 'put').mockImplementation((key, value, options) => {
      if (!key.includes(`/${CUT}/`) || key.includes(DATAFORSEO_CHECKPOINT_PREFIX + '/')) return put(key, value, options);
      stopped.abort();
      throw new Error('Synthetic archive write failure');
    });
    try { await expect(run('dataforseo', '2026-12-21T12:45:00Z', monday.fetchImpl, env.STORE, stopped.signal, { ...closing, part: 1, closing: false })).rejects.toThrow(); }
    finally { lost.mockRestore(); }
    const bought = panelCalls(monday.calls);
    // The last part of the collection: no later one can go on with the panel.
    expect(await unreadable(() => run('dataforseo', '2026-12-22T10:45:00Z', monday.fetchImpl, env.STORE, undefined, { ...closing, part: 2, closing: true })))
      .toMatchObject({ unfinished: 0, outcomes: expect.arrayContaining([expect.objectContaining({ asset: CUT, status: 'error', errorCode: LOCAL_STORE_FAILED })]) });
    expect((await run('dataforseo-recovery', '2026-12-22T12:15:00Z', monday.fetchImpl)).outcomes)
      .toContainEqual(expect.objectContaining({ asset: CUT, reportDate: '2026-12-21', status: 'success', costUsd: 0 }));
    expect(panelCalls(monday.calls)).toBe(bought);
    expect(network).not.toHaveBeenCalled();
  } finally { network.mockRestore(); }
});

it.each(['no', 'the read of a saved response', 'the storage listing'] as const)(
  'the weekly run repairs a monthly report paid for days before instead of buying it, the week after when %s fails', async (failure) => {
    const network = offline();
    try {
      const run = await hostedRunner('serp-competitors');
      await paidButNotArchived(run, { report: 'serp-competitors' });
      const provider = connected();
      const part = (day: string, number: number, closing = false) => run('dataforseo', `${day}T12:45:00Z`, provider.fetchImpl, env.STORE, undefined,
        { dueAt: `${day}T12:45:00.000Z`, part: number, stopAtMs: Infinity, closing });
      const repaired = { asset: CUT, reportDate: '2026-12-21', status: 'success', costUsd: 0 };
      if (failure === 'no') {
        const monday = await part('2026-12-28', 1);
        expect(monday).toMatchObject({ failed: 0, unfinished: 0 });
        expect(monday.repairDiscoveryFailed).toBeUndefined();
        expect(monday.outcomes[0]).toMatchObject(repaired);
      } else {
        const list = failure === 'the storage listing' ? vi.spyOn(env.RAW_SIGNALS, 'list').mockRejectedValue(new Error('Synthetic listing failure')) : null;
        try {
          expect(await unreadable(() => part('2026-12-28', 1))).toMatchObject({ failed: list ? 0 : 1, unfinished: 1, backOff: true, repairDiscoveryFailed: true });
          for (const closing of [false, true]) {
            expect(await unreadable(() => part('2026-12-28', 2, closing))).toMatchObject({ attempted: 0, unfinished: closing ? 0 : 1, repairDiscoveryFailed: true });
          }
        } finally { list?.mockRestore(); }
        // No daily recovery ran in between.
        expect((await part('2027-01-04', 1)).outcomes).toMatchObject([repaired]);
      }
      expect(provider.calls.filter(call => String(call.task.tag).startsWith(`${CUT}:`))).toHaveLength(0);
      expect(network).not.toHaveBeenCalled();
    } finally { network.mockRestore(); }
  });

it('archives every search a killed recovery paid for, also of a term that ended the same day', async () => {
  const network = offline();
  try {
    const run = await hostedRunner('serp-panel', { assets: { ...PANEL.assets,
      [CUT]: { queries: [...PANEL.assets[CUT].queries, { query: 'meadow parking', until: '2026-12-22' }] } } });
    await run('dataforseo', '2026-12-21T12:45:00Z', outageFor(CUT));
    await nothingWasSent();
    const tuesday = connected(), killed = new AbortController();
    await expect(run('dataforseo-recovery', '2026-12-22T12:15:00Z', (async (input, init) => {
      const answer = await tuesday.fetchImpl(input, init);
      if (panelCalls(tuesday.calls) === 6) setTimeout(() => killed.abort(), 0);
      return answer;
    }) as typeof fetch, { ...env.STORE, write: work => killed.signal.aborted ? Promise.reject(new Error('Synthetic killed process')) : env.STORE.write(work) },
    killed.signal)).rejects.toThrow();
    expect(panelCalls(tuesday.calls)).toBe(6);
    const wednesday = connected();
    expect(await run('dataforseo-recovery', '2026-12-23T12:15:00Z', wednesday.fetchImpl)).toMatchObject({ attempted: 1, succeeded: 1 });
    expect(panelCalls(wednesday.calls)).toBe(0);
    expect(await pgRows(`SELECT request_count::int AS searches FROM noticeos.archive_runs
      WHERE asset_id=$1 AND report='serp-panel' AND report_date='2026-12-21' AND status='success'`, [CUT])).toEqual([{ searches: 6 }]);
    expect(network).not.toHaveBeenCalled();
  } finally { network.mockRestore(); }
});

/** Replaces the settings of a running workspace. */
async function reseeded(queries: SerpPanelConfig['assets'][string]['queries']) {
  await emptyTables(['config_documents']);
  forgetConfigCache();
  return await hostedRunner('serp-panel', { assets: { ...PANEL.assets, [CUT]: { queries } } });
}
const terms = (count: number) => Array.from({ length: count }, (_, index) => `meadow term ${index}`);

it.each(['archived at once', 'its archive lost and repaired the day after'] as const)(
  'collects a late panel whose ended term was replaced since, which put the due day over the limit, %s', async (how) => {
    const network = offline();
    try {
      const ended = { query: 'meadow parking', until: '2026-12-21' };
      await (await reseeded([ended, ...terms(SERP_PANEL_QUERY_LIMIT - 1)]))('dataforseo', '2026-12-21T12:45:00Z', outageFor(CUT));
      await nothingWasSent();
      const run = await reseeded([ended, ...terms(SERP_PANEL_QUERY_LIMIT)]);
      const late = connected();
      if (how !== 'archived at once') await lostHostedArchive(run, late.fetchImpl, 'dataforseo-recovery', '2026-12-23T12:15:00Z');
      expect(await run('dataforseo-recovery', how === 'archived at once' ? '2026-12-23T12:15:00Z' : '2026-12-24T12:15:00Z', late.fetchImpl))
        .toMatchObject({ attempted: 1, succeeded: 1, outcomes: [{ asset: CUT, reportDate: '2026-12-21', status: 'success' }] });
      expect(panelCalls(late.calls)).toBe(SERP_PANEL_QUERY_LIMIT * 2);
      expect(network).not.toHaveBeenCalled();
    } finally { network.mockRestore(); }
  });

it.each(['2026-12-19', '2026-12-20'] as const)(
  'restores a paid panel of the most terms at no cost when another term had ended on %s, also after the lookup of repairs failed', async (until) => {
    const network = offline();
    try {
      const run = await reseeded([{ query: 'meadow parking', until }, ...terms(SERP_PANEL_QUERY_LIMIT)]);
      const paid = connected();
      await lostHostedArchive(run, paid.fetchImpl);
      expect(await run('dataforseo', '2026-12-23T12:45:00Z', paid.fetchImpl, rejectingQueries(repairDates)))
        .toMatchObject({ repairDiscoveryFailed: true });
      expect(await run('dataforseo-recovery', '2026-12-24T12:15:00Z', paid.fetchImpl)).toMatchObject({ attempted: 1, succeeded: 1, costUsd: 0,
        outcomes: [{ asset: CUT, reportDate: '2026-12-21', status: 'success' }] });
      expect(await pgRows(`SELECT request_count::int AS searches FROM noticeos.archive_runs
        WHERE asset_id=$1 AND report='serp-panel' AND status='success'`, [CUT])).toEqual([{ searches: SERP_PANEL_QUERY_LIMIT * 2 }]);
      expect(paid.calls.filter(call => String(call.task.tag).startsWith(`${CUT}:`))).toHaveLength(SERP_PANEL_QUERY_LIMIT * 2);
      expect(network).not.toHaveBeenCalled();
    } finally { network.mockRestore(); }
  });

/** What someone can change in the settings between a lost archive and its repair. */
const edits: [edit: string, queries: SerpPanelConfig['assets'][string]['queries']][] = [
  ['a term was added', [...terms(2), 'meadow term 2']],
  ['a term was removed', terms(1)],
  ['a term got a group', ['meadow term 0', { query: 'meadow term 1', label: 'head' }]],
  ['the list has too many terms', terms(SERP_PANEL_QUERY_LIMIT + 1)],
];

it.each(edits.flatMap(([edit, queries]) => [true, false].map((found) => [edit, found, queries] as const)))(
  'restores a lost panel whole at no cost when %s since, and buys none of it again (the dates to repair were found: %s)', async (_, found, queries) => {
    const network = offline();
    try {
      const provider = connected();
      await lostHostedArchive(await reseeded(terms(2)), provider.fetchImpl);
      const searches = () => provider.calls.filter(call => String(call.task.tag).startsWith(`${CUT}:`)).length;
      expect(searches()).toBe(4);
      const run = await reseeded([...queries]);
      if (!found) {
        expect(await run('dataforseo', '2026-12-24T12:45:00Z', provider.fetchImpl, rejectingQueries(repairDates))).toMatchObject({ repairDiscoveryFailed: true });
        expect(searches()).toBe(4);
      }
      expect((await run('dataforseo-recovery', '2026-12-25T12:15:00Z', provider.fetchImpl)).outcomes)
        .toMatchObject([{ asset: CUT, reportDate: '2026-12-21', status: 'success', costUsd: 0 }]);
      expect((await cutReports()).at(-1)).toEqual(unmarked('2026-12-21', 4));
      await run('dataforseo', '2026-12-26T12:45:00Z', provider.fetchImpl);
      expect(searches()).toBe(4);
      expect(network).not.toHaveBeenCalled();
    } finally { network.mockRestore(); }
  });

it.each(['this', 'an earlier'])('does not store a panel of which only some searches were bought when nothing goes on with it (answers saved by %s version)', async (version) => {
  const network = offline();
  try {
    const run = await hostedRunner(), monday = connected(), killed = new AbortController();
    await expect(run('dataforseo', '2026-12-21T12:45:00Z', (async (input, init) => {
      const answer = await monday.fetchImpl(input, init);
      if (panelCalls(monday.calls) === 3) setTimeout(() => killed.abort(), 0);
      return answer;
    }) as typeof fetch, { ...env.STORE, write: work => killed.signal.aborted ? Promise.reject(new Error('Synthetic killed process')) : env.STORE.write(work) },
    killed.signal)).rejects.toThrow();
    await nothingWasSent();
    if (version === 'an earlier') await withoutPlans();
    expect(await run('dataforseo-recovery', '2026-12-22T12:15:00Z', monday.fetchImpl)).toMatchObject({ succeeded: 0,
      outcomes: [{ reportDate: '2026-12-21', errorCode: DATAFORSEO_UNRECOVERABLE_ERROR }] });
    expect(await pgRows("SELECT 1 FROM noticeos.archive_runs WHERE report='serp-panel' AND status<>'error'")).toEqual([]);
    expect(network).not.toHaveBeenCalled();
  } finally { network.mockRestore(); }
});

it('restores a panel as incomplete when the paid answer of a term that ended since was never saved', async () => {
  const network = offline();
  try {
    const run = await reseeded([...terms(2), { query: 'meadow parking', until: '2026-12-21' }]);
    const provider = connected();
    const put = env.RAW_SIGNALS.put.bind(env.RAW_SIGNALS);
    // The storage fails from the last answer on, so the archive that would hold it is lost too.
    const unsaved = vi.spyOn(env.RAW_SIGNALS, 'put').mockImplementation((key, value, options) =>
      key.includes(`/${CUT}/`) && provider.calls.at(-1)?.task.keyword === 'meadow parking' && provider.calls.at(-1)?.task.device === 'desktop'
        ? Promise.reject(new Error('Synthetic storage failure')) : put(key, value, options));
    try {
      expect((await run('dataforseo', '2026-12-21T12:45:00Z', provider.fetchImpl)).outcomes)
        .toContainEqual(expect.objectContaining({ asset: CUT, errorCode: LOCAL_STORE_FAILED }));
    } finally { unsaved.mockRestore(); }
    const searches = provider.calls.length;

    // A report that cannot be marked is not restored yet: it would read as complete.
    expect(await run('dataforseo-recovery', '2026-12-22T12:15:00Z', provider.fetchImpl, refusingMarks())).toMatchObject({ attempted: 1, failed: 1, costUsd: 0,
      outcomes: [{ asset: CUT, reportDate: '2026-12-21', errorCode: LOCAL_STORE_FAILED }] });
    expect(await run('dataforseo-recovery', '2026-12-23T12:15:00Z', provider.fetchImpl)).toMatchObject({ attempted: 1, succeeded: 1, costUsd: 0,
      outcomes: [{ asset: CUT, reportDate: '2026-12-21', status: 'success' }] });
    expect(await pgRows(`SELECT status, error_code AS code, request_count::int AS searches, cost_usd::float AS cost FROM noticeos.archive_runs
      WHERE asset_id=$1 AND report='serp-panel' AND requested_at >= '2026-12-22' ORDER BY finished_at`, [CUT])).toEqual([
      { status: 'error', code: LOCAL_STORE_FAILED, searches: 0, cost: 0 },
      { status: 'success', code: null, searches: 5, cost: 0 }, { status: 'error', code: 'dataforseo_partial_checkpoint_incomplete', searches: 0, cost: 0 }]);
    expect(await run('dataforseo-recovery', '2026-12-24T12:15:00Z', provider.fetchImpl)).toMatchObject(nothingToDo);
    expect(provider.calls).toHaveLength(searches);
    expect(network).not.toHaveBeenCalled();
  } finally { network.mockRestore(); }
});

it.each([
  ['the connection drops', '2026-12-27', '2026-12-28', '2026-12-21'],
  ['the app restarts', '2026-12-27', '2026-12-28', '2026-12-21'],
  ['the app restarts', '2026-12-30', '2026-12-31', '2026-12-30'],
] as const)('files an owed panel under one day and pays for each search once when %s at the end of %s', async (stop, day, next, reportDate) => {
  const network = offline();
  try {
    const run = await hostedRunner();
    await run('dataforseo', '2026-12-21T12:45:00Z', outageFor(CUT));
    await nothingWasSent();
    const provider = connected(), lost = cutUplink(provider.fetchImpl), restart = new AbortController();
    const part = (iso: string, number: number, fetchImpl: typeof fetch, signal?: AbortSignal) => run('dataforseo-recovery', iso, fetchImpl, env.STORE, signal,
      { dueAt: `${day}T23:50:00.000Z`, part: number, stopAtMs: Infinity, closing: false });
    const first = part(`${day}T23:50:00Z`, 1, ((input, init) => {
      if (panelCalls(provider.calls) < 3) return provider.fetchImpl(input, init);
      if (stop === 'the connection drops') return lost(input, init);
      restart.abort();
      return Promise.reject(restart.signal.reason);
    }) as typeof fetch, restart.signal);
    if (stop === 'the connection drops') expect(await first).toMatchObject({ attempted: 0, unfinished: 1, backOff: true });
    else await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    await nothingWasSent();
    expect(panelCalls(provider.calls)).toBe(3);

    expect(await part(`${next}T00:10:00Z`, 2, provider.fetchImpl)).toMatchObject({ attempted: 1, succeeded: 1, unfinished: 0,
      outcomes: [{ asset: CUT, reportDate, status: 'success' }] });
    const searches = provider.calls.filter(call => call.url.endsWith(SERP_PATH)).map(call => JSON.stringify(call.task));
    expect(searches).toHaveLength(4);
    expect(new Set(searches).size).toBe(4);
    expect(await pgRows(`SELECT report_date::text AS date, request_count::int AS searches FROM noticeos.archive_runs
      WHERE asset_id=$1 AND report='serp-panel' AND status='success'`, [CUT])).toEqual([{ date: reportDate, searches: 4 }]);
    expect(await owedPanels()).toBeNull();
    expect(network).not.toHaveBeenCalled();
  } finally { network.mockRestore(); }
});

/** A customer server that tracks only CUT's terms. */
async function tracking(queries: SerpPanelConfig['assets'][string]['queries'], osTimeZone = 'UTC') {
  await emptyTables(['config_documents']);
  forgetConfigCache();
  return await hostedRunner('serp-panel', { assets: { [CUT]: { queries } } }, osTimeZone);
}
const parking = (until: string) => ({ query: 'meadow parking', until });
const cutReports = () => pgRows(`SELECT report_date::text AS date, status, error_code AS code, request_count::int AS searches
  FROM noticeos.archive_runs WHERE asset_id=$1 AND report='serp-panel' ORDER BY run_seq`, [CUT]);
const part = (dueAt: string, number: number, closing = false): DataForSeoCollection => ({ dueAt: new Date(dueAt).toISOString(), part: number, stopAtMs: Infinity, closing });
/** Cannot save the paid answers for `meadow parking` on these devices, and the app is killed before the report is stored. */
async function killedUnsaved(provider: ReturnType<typeof connected>, devices: string[], collect: (store: WorkspaceStore) => Promise<unknown>) {
  let killed = false;
  const put = env.RAW_SIGNALS.put.bind(env.RAW_SIGNALS);
  const storage = vi.spyOn(env.RAW_SIGNALS, 'put').mockImplementation((key, value, options) => {
    const last = provider.calls.at(-1)?.task, saved = key.includes(DATAFORSEO_CHECKPOINT_PREFIX + '/');
    if (!killed && (!key.includes(`/${CUT}/`) || (saved && !(last?.keyword === 'meadow parking' && devices.includes(String(last.device)))))) return put(key, value, options);
    killed ||= !saved;
    return Promise.reject(new Error('Synthetic storage failure'));
  });
  const store: WorkspaceStore = { ...env.STORE, write: work => killed ? Promise.reject(new Error('Synthetic database failure')) : env.STORE.write(work) };
  try { await expect(collect(store)).rejects.toThrow(); } finally { storage.mockRestore(); }
}
/** Answers this many searches, then the connection drops. */
function dropsAfter(provider: ReturnType<typeof connected>, searches: number): typeof fetch {
  const before = panelCalls(provider.calls), lost = cutUplink(provider.fetchImpl);
  return ((input, init) => (panelCalls(provider.calls) - before < searches ? provider.fetchImpl : lost)(input, init)) as typeof fetch;
}
/** A standalone installation that tracks only CUT's terms, with a daily recovery and no wait between retries. */
const standalone = (queries: SerpPanelConfig['assets'][string]['queries'], osTimeZone = 'UTC') => (collect: typeof runDataForSeoDumps, iso: string, fetchImpl: typeof fetch,
  STORE: WorkspaceStore = env.STORE, collection?: DataForSeoCollection) => collect({ ...env, STORE }, { login: 'fixture-login', password: 'fixture-password',
  retryBackoffMs: [], serpPanelConfig: { assets: { [CUT]: { queries } } }, scheduledAssets: families(CUT), osTimeZone, fetchImpl, nowMs: at(iso), recoveryFollows: true, collection });
const unmarked = (date: string, searches: number) => ({ date, status: 'success', code: null, searches });
const incomplete = (date: string, searches: number) => [unmarked(date, searches), { date, status: 'error', code: 'dataforseo_partial_checkpoint_incomplete', searches: 0 }];
const withoutLostAnswer = (date: string, searches: number) => [unmarked(date, searches), { date, status: 'error', code: 'dataforseo_partial_already_purchased', searches: 0 }];

it.each([
  ['as incomplete when DataForSEO refused the added term', [...terms(2), 'meadow term 2'], [40501, 40501], LOCAL_STORE_FAILED, incomplete('2026-12-21', 4)],
  ['as incomplete when one search of the added term got no answer', [...terms(2), 'meadow term 2'], [40501, null], LOCAL_STORE_FAILED, incomplete('2026-12-21', 4)],
  ['as incomplete when DataForSEO refused the term that replaced one of them', ['meadow term 0', 'meadow term 2'], [40501, 40501], LOCAL_STORE_FAILED, incomplete('2026-12-21', 4)],
  ['as incomplete when DataForSEO refused all the new terms', ['meadow term 2'], [40501, 40501], 'dataforseo_task_40501', incomplete('2026-12-21', 4)],
] as const)('restores a panel that was collected again on its day with other terms, %s', async (_, queries, answers, errorCode, restored) => {
  const network = offline();
  try {
    const provider = connected(), run = await reseeded(terms(2));
    await withoutArchive(() => run('dataforseo', '2026-12-21T12:45:00Z', provider.fetchImpl));
    const again = await reseeded([...queries]);
    let asked = 0;
    const second = (async (input, init) => {
      const [task] = typeof init?.body === 'string' ? JSON.parse(init.body) as { keyword?: string }[] : [];
      if (task?.keyword !== 'meadow term 2') return await provider.fetchImpl(input, init);
      const code = answers[asked++] ?? null;
      if (code === null) throw new TypeError('Synthetic lost answer');
      return Response.json({ status_code: 20000, cost: 0, tasks: [{ status_code: code, status_message: 'Invalid Field: keyword.', cost: 0, result: null }] });
    }) as typeof fetch;
    await withoutArchive(() => again('dataforseo', '2026-12-21T15:00:00Z', second, env.STORE, undefined, part('2026-12-21T15:00:00Z', 1)), errorCode);
    expect((await again('dataforseo-recovery', '2026-12-22T12:15:00Z', provider.fetchImpl)).outcomes)
      .toMatchObject([{ asset: CUT, reportDate: '2026-12-21', status: 'success', costUsd: 0 }]);
    expect((await cutReports()).slice(2)).toEqual(restored);
    expect(provider.calls.filter(call => String(call.task.tag).startsWith(`${CUT}:`))).toHaveLength(4);
    expect(network).not.toHaveBeenCalled();
  } finally { network.mockRestore(); }
});

it.each([
  ['the next recovery', 'UTC', 'dataforseo-recovery', '2026-12-22', '2026-12-22T12:15:00Z', '2026-12-23T12:15:00Z', 1],
  // The term's day ends there at 11:00 UTC.
  ['a later part of the recovery', 'Pacific/Auckland', 'dataforseo-recovery', '2026-12-22', '2026-12-22T10:50:00Z', '2026-12-22T11:10:00Z', 2],
  ['a later part on the day of the report', 'Pacific/Auckland', 'dataforseo', '2026-12-21', '2026-12-21T10:50:00Z', '2026-12-21T11:10:00Z', 2],
] as const)('finishes an owed panel as incomplete in %s when the paid answer of a term that ended since was never saved', async (_, zone, job, until, first, next, number) => {
  const run = await tracking([...terms(2), parking(until)], zone);
  await run('dataforseo', '2026-12-21T09:45:00Z', outageFor(CUT));
  await nothingWasSent();
  const provider = connected();
  await killedUnsaved(provider, ['desktop'], store => run(job, first, provider.fetchImpl, store, undefined, part(first, 1)));
  expect(await run(job, next, provider.fetchImpl, env.STORE, undefined, part(number === 1 ? next : first, number))).toMatchObject({ attempted: 1, succeeded: 1 });
  expect(panelCalls(provider.calls)).toBe(6);
  expect((await cutReports()).slice(-2)).toEqual(withoutLostAnswer('2026-12-21', 5));
});

it.each([['has ended since', parking('2026-12-21')], ['is still tracked', 'meadow parking']] as const)(
  'stores a panel in the last part of its collection when the only answer missing is a lost one of a term that %s', async (_, last) => {
    const provider = connected(), dueAt = '2026-12-21T12:45:00Z', run = standalone([...terms(2), last]);
    await killedUnsaved(provider, ['desktop'], store => run(runDataForSeoDumps, dueAt, provider.fetchImpl, store));
    expect(await run(runDataForSeoDumps, '2026-12-22T08:00:00Z', provider.fetchImpl, env.STORE, part(dueAt, 2, true))).toMatchObject({ attempted: 1, succeeded: 1 });
    expect(panelCalls(provider.calls)).toBe(6);
    expect(await cutReports()).toEqual(withoutLostAnswer('2026-12-21', 5));
  });

it('goes on with an owed panel after DataForSEO failed the one term left, although the answers of an ended term are lost', async () => {
  const run = standalone(['my plume', parking('2026-12-22')]), provider = connected();
  await run(runDataForSeoDumps, '2026-12-21T12:45:00Z', cutUplink(provider.fetchImpl));
  const failing = ((input, init) => String(init?.body).includes('my plume')
    ? Promise.resolve(Response.json({ status_code: 20000, status_message: 'Ok.', cost: 0, tasks: [{ status_code: 50000, status_message: 'Internal Error.', cost: 0, result: null }] }))
    : provider.fetchImpl(input, init)) as typeof fetch;
  await killedUnsaved(provider, ['mobile', 'desktop'], store => run(runDataForSeoRecovery, '2026-12-22T12:15:00Z', failing, store));
  expect(await run(runDataForSeoRecovery, '2026-12-23T12:15:00Z', failing)).toMatchObject({ failed: 1, outcomes: [{ errorCode: 'dataforseo_task_50000' }] });
  expect(await run(runDataForSeoRecovery, '2026-12-24T12:15:00Z', provider.fetchImpl)).toMatchObject({ attempted: 1, succeeded: 1 });
  expect(panelCalls(provider.calls)).toBe(4);
  expect((await cutReports()).slice(-2)).toEqual(withoutLostAnswer('2026-12-21', 2));
});

it.each(['2026-12-22', '2026-12-23'] as const)('finishes a half-bought panel whose ended term was replaced since, with the ended term on the list until %s', async (listed) => {
  const provider = connected(), limit = SERP_PANEL_QUERY_LIMIT, ended = parking('2026-12-21');
  const refused = ((input, init) => panelCalls(provider.calls) < 10 ? provider.fetchImpl(input, init)
    : Promise.resolve(Response.json({ status_code: 40200, status_message: 'Payment Required.', cost: 0, tasks: [] }, { status: 402 }))) as typeof fetch;
  await (await tracking([...terms(limit - 1), ended]))('dataforseo', '2026-12-21T12:45:00Z', refused);
  // One more current term than the limit: nothing is bought, and the panel is not given up.
  if (listed === '2026-12-23') {
    expect(await (await tracking([...terms(limit + 1), ended]))('dataforseo-recovery', '2026-12-22T12:15:00Z', provider.fetchImpl)).toMatchObject({ succeeded: 0 });
    expect(panelCalls(provider.calls)).toBe(10);
  }
  expect(await (await tracking([...terms(limit), ended]))('dataforseo-recovery', `${listed}T12:15:00Z`, provider.fetchImpl)).toMatchObject({ attempted: 1, succeeded: 1 });
  expect(panelCalls(provider.calls)).toBe(limit * 2);
  expect((await cutReports()).at(-1)).toEqual(unmarked('2026-12-21', limit * 2));
});

it.each([
  ['that was replaced since', 'UTC', '2026-12-22', SERP_PANEL_QUERY_LIMIT, '2026-12-21T09:45:00Z', '2026-12-22T12:15:00Z', '2026-12-23T12:15:00Z', '2026-12-21'],
  // Its last day there is the day before the report's.
  ['whose last day was the one before in UTC', 'America/Los_Angeles', '2026-12-21', 2, null, '2026-12-22T02:00:00Z', '2026-12-23T02:00:00Z', '2026-12-22'],
] as const)('keeps the paid answers of an ended term %s when a recovery finishes the panel', async (_, zone, until, current, outage, first, next, date) => {
  const provider = connected(), before = await tracking([parking(until), ...terms(Math.min(current, SERP_PANEL_QUERY_LIMIT - 1))], zone);
  if (outage) {
    await before('dataforseo', outage, outageFor(CUT));
    await nothingWasSent();
  }
  await before(outage ? 'dataforseo-recovery' : 'dataforseo', first, dropsAfter(provider, 3));
  await nothingWasSent();
  expect(await (await tracking([parking(until), ...terms(current)], zone))('dataforseo-recovery', next, provider.fetchImpl)).toMatchObject({ attempted: 1, succeeded: 1 });
  expect(panelCalls(provider.calls)).toBe(current * 2 + 2);
  expect((await cutReports()).at(-1)).toEqual(unmarked(date, current * 2 + 2));
});

it.each([
  ['a tracked term ended since', 'UTC', '2026-12-22', '2026-12-21', '2026-12-21T12:45:00Z', '2026-12-23T12:15:00Z', true],
  ['a tracked term ended since', 'UTC', '2026-12-22', '2026-12-21', '2026-12-21T12:45:00Z', '2026-12-23T12:15:00Z', false],
  // The day of the purchase is already Dec 23 there.
  ['a term had ended by the workspace’s own day', 'Pacific/Auckland', '2026-12-22', '2026-12-22', '2026-12-22T12:15:00Z', '2026-12-23T12:15:00Z', true],
] as const)('restores a lost report of keyword ideas at no cost when %s (%s, ended on %s, filed under %s, the dates to repair were found: %#)',
  async (_, zone, until, reportDate, bought, next, found) => {
    const network = offline();
    try {
      const run = await hostedRunner('keyword-ideas', { assets: { [CUT]: { queries: [...PANEL.assets[CUT].queries, parking(until)] } } }, zone);
      const provider = connected(), ideas = () => provider.calls.filter(call => call.task.tag === `${CUT}:keyword-ideas`).length;
      await lostHostedArchive(run, provider.fetchImpl, 'dataforseo', bought);
      expect(ideas()).toBe(1);
      if (!found) {
        expect(await run('dataforseo', next, provider.fetchImpl, rejectingQueries(repairDates))).toMatchObject({ attempted: 0, repairDiscoveryFailed: true });
      }
      expect((await run('dataforseo-recovery', found ? next : '2026-12-24T12:15:00Z', provider.fetchImpl)).outcomes)
        .toMatchObject([{ asset: CUT, report: 'keyword-ideas', reportDate, status: 'success', costUsd: 0 }]);
      await run('dataforseo', '2026-12-28T12:45:00Z', provider.fetchImpl);
      expect(ideas()).toBe(1);
      expect(network).not.toHaveBeenCalled();
    } finally { network.mockRestore(); }
  });

const outOfCredit = () => Promise.resolve(Response.json({ status_code: 40200, status_message: 'Payment Required.', cost: 0, tasks: [] }, { status: 402 }));

it.each([false, true])('goes on with a panel west of UTC of which only an ended term was bought (customer server: %s)', async (hosted) => {
  const queries = [parking('2026-12-21'), ...terms(2)], zone = 'America/Los_Angeles', provider = connected();
  const customer = hosted ? await tracking(queries, zone) : null, own = standalone(queries, zone);
  const limited = ((input, init) => panelCalls(provider.calls) < 2 ? provider.fetchImpl(input, init) : outOfCredit()) as typeof fetch;
  // Still Dec 21 there.
  await (customer ? customer('dataforseo', '2026-12-22T02:45:00Z', limited) : own(runDataForSeoDumps, '2026-12-22T02:45:00Z', limited));
  const next = '2026-12-23T12:15:00Z';
  expect((await (customer ? customer('dataforseo-recovery', next, provider.fetchImpl) : own(runDataForSeoRecovery, next, provider.fetchImpl))).outcomes)
    .toMatchObject([{ asset: CUT, reportDate: '2026-12-22', status: 'success' }]);
  expect(panelCalls(provider.calls)).toBe(6);
  expect((await cutReports()).at(-1)).toEqual(unmarked('2026-12-22', 6));
});

it('stores a late panel at no cost the day after its archive failed when a term had ended before it was bought (standalone server)', async () => {
  const run = standalone([...terms(2), parking('2026-12-21')]), provider = connected();
  await run(runDataForSeoDumps, '2026-12-21T12:45:00Z', cutUplink(provider.fetchImpl));
  await nothingWasSent();
  const put = env.RAW_SIGNALS.put.bind(env.RAW_SIGNALS);
  const lost = vi.spyOn(env.RAW_SIGNALS, 'put').mockImplementation((key, value, options) =>
    key.includes(DATAFORSEO_CHECKPOINT_PREFIX + '/') ? put(key, value, options) : Promise.reject(new Error('Synthetic archive write failure')));
  try { expect((await run(runDataForSeoRecovery, '2026-12-22T12:15:00Z', provider.fetchImpl)).outcomes).toMatchObject([{ errorCode: LOCAL_STORE_FAILED }]); }
  finally { lost.mockRestore(); }
  expect(panelCalls(provider.calls)).toBe(4);
  expect((await run(runDataForSeoRecovery, '2026-12-23T12:15:00Z', provider.fetchImpl)).outcomes)
    .toMatchObject([{ asset: CUT, reportDate: '2026-12-21', status: 'success', costUsd: 0 }]);
  expect(panelCalls(provider.calls)).toBe(4);
  expect((await cutReports()).at(-1)).toEqual(unmarked('2026-12-21', 4));
});

it.each([false, true])('has nothing left to finish the day after a panel was refused for too many terms (customer server: %s)', async (hosted) => {
  const provider = connected(), outage = cutUplink(provider.fetchImpl), tooMany = terms(SERP_PANEL_QUERY_LIMIT + 1);
  await (hosted ? (await tracking(terms(2)))('dataforseo', '2026-12-21T12:45:00Z', outage) : standalone(terms(2))(runDataForSeoDumps, '2026-12-21T12:45:00Z', outage));
  await nothingWasSent();
  const customer = hosted ? await tracking(tooMany) : null;
  const recover = (iso: string) => customer ? customer('dataforseo-recovery', iso, provider.fetchImpl) : standalone(tooMany)(runDataForSeoRecovery, iso, provider.fetchImpl);
  expect((await recover('2026-12-22T12:15:00Z')).outcomes).toMatchObject([{ asset: CUT, errorCode: 'config_invalid' }]);
  const next = await recover('2026-12-23T12:15:00Z');
  expect(next).toMatchObject({ attempted: 0, failed: 0 });
  expect(next.repairDiscoveryFailed).toBeUndefined();
  expect(panelCalls(provider.calls)).toBe(0);
});

/** A weekly run of a customer server that tracks only CUT's terms, with or without a daily recovery after it. */
const weekly = (queries: SerpPanelConfig['assets'][string]['queries'], recoveryFollows: boolean, osTimeZone = 'UTC') =>
  (iso: string, fetchImpl: typeof fetch, more: Partial<Parameters<typeof runDataForSeoDumps>[1]> = {}, collect = runDataForSeoDumps) => collect(env, { login: 'fixture-login',
    password: 'fixture-password', retryBackoffMs: [], fenceUnsettled: true, monthlyCapUsd: 25, recoveryFollows, osTimeZone, fetchImpl, nowMs: at(iso),
    serpPanelConfig: { assets: { [CUT]: { queries } } }, scheduledAssets: families(CUT), ...more });
const stoppedAfter = (provider: ReturnType<typeof connected>, searches: number) =>
  ((input, init) => panelCalls(provider.calls) < searches ? provider.fetchImpl(input, init) : outOfCredit()) as typeof fetch;

it.each(['ended', 'left the list'].flatMap((how) => [
  [how, 'when somebody collects two days later, and a daily recovery follows', '2026-12-23T12:45:00Z', true],
  [how, 'when somebody collects two days later', '2026-12-23T12:45:00Z', false],
  [how, 'with the next weekly run', '2026-12-28T12:45:00Z', false],
] as [string, string, string, boolean][]))('stores a stopped panel at no cost when the term that it had not asked for yet has %s, %s', async (how, _, next, follows) => {
  await tracking(terms(2));
  const provider = connected(), third = how === 'ended' ? parking('2026-12-22') : 'meadow parking';
  await weekly([...terms(2), third], follows)('2026-12-21T12:45:00Z', stoppedAfter(provider, 4));
  const run = weekly(how === 'ended' ? [...terms(2), third] : terms(2), follows);
  const { outcomes } = await run(next, provider.fetchImpl);
  if (follows) await run('2026-12-24T12:15:00Z', provider.fetchImpl, {}, runDataForSeoRecovery);
  expect(await cutReports()).toContainEqual(unmarked('2026-12-21', 4));
  // The next weekly run also buys the panel of its own week.
  const own = outcomes.filter(({ reportDate }) => reportDate === '2026-12-28');
  expect(own).toHaveLength(next.startsWith('2026-12-28') ? 1 : 0);
  expect(panelCalls(provider.calls)).toBe(4 + own.length * 4);
});

it.each([['UTC', '2026-12-22T00:05:00Z', '2026-12-21', '2026-12-21'], ['Pacific/Auckland', '2026-12-22T11:05:00Z', '2026-12-22', '2026-12-22'],
  ['America/Los_Angeles', '2026-12-22T08:05:00Z', '2026-12-21', '2026-12-22']])(
  'restores a lost panel at no cost when a term ended at midnight in %s, between two parts of the collection', async (zone, after, until, date) => {
    const queries = [...terms(2), parking(until)], run = await tracking(queries, zone), provider = connected();
    const dueAt = new Date(at(after) - 20 * 60_000).toISOString();
    await run('dataforseo', dueAt, provider.fetchImpl, undefined, undefined, { ...part(dueAt, 1), personWaiting: () => Promise.resolve(panelCalls(provider.calls) >= 4) });
    expect(panelCalls(provider.calls)).toBe(4);
    await lostHostedArchive((job, iso, fetchImpl) => run(job, iso, fetchImpl, undefined, undefined, part(dueAt, 2)), provider.fetchImpl, 'dataforseo', after);
    expect((await run('dataforseo-recovery', '2026-12-23T12:15:00Z', provider.fetchImpl)).outcomes)
      .toMatchObject([{ asset: CUT, reportDate: date, status: 'success', costUsd: 0 }]);
    expect((await cutReports()).at(-1)).toEqual(unmarked(date, 4));
    expect(panelCalls(provider.calls)).toBe(4);
  });

it.each([['the other terms were replaced', false], ['the other terms were replaced', true]] as const)(
  'buys the whole panel two days after the credit ran out when %s (a daily recovery follows: %s)', async (_, follows) => {
    await tracking(terms(3));
    const provider = connected();
    await weekly(terms(3), follows)('2026-12-21T12:45:00Z', stoppedAfter(provider, 2));
    expect(panelCalls(provider.calls)).toBe(2);
    const replaced = [...terms(1), 'meadow parking', 'meadow opening hours'];
    expect((await weekly(replaced, follows)('2026-12-23T12:45:00Z', provider.fetchImpl)).outcomes.at(-1)).toMatchObject({ status: 'success', reportDate: '2026-12-23' });
    expect(await cutReports()).toContainEqual(unmarked('2026-12-23', 6));
  });

/** While `work` runs, every listing of the storage has one entry on a page. */
async function onePerPage<T>(work: () => Promise<T>): Promise<T> {
  const list = env.RAW_SIGNALS.list.bind(env.RAW_SIGNALS);
  const pages = vi.spyOn(env.RAW_SIGNALS, 'list').mockImplementation((options) => list({ ...options, limit: 1 }));
  try { return await work(); } finally { pages.mockRestore(); }
}

it.each([
  ['buys', 'nothing was paid for it before', null],
  ['does not buy', 'a run of Thursday paid for it and was killed', terms(2)],
  ['does not buy', 'a run of Thursday paid for other terms and could not store it', ['meadow parking']],
] as const)('%s a panel in a later part of the weekly collection when the listing fails and %s', async (does, _, before) => {
  await tracking(terms(2));
  const provider = connected(), monday = '2026-12-28T12:45:00Z', reports = ['ranked-keywords', 'serp-panel'];
  if (before) {
    const thursday = (store: WorkspaceStore) => weekly([...before], true)('2026-12-24T12:45:00Z', provider.fetchImpl, {}, (own, options) => runDataForSeoDumps({ ...own, STORE: store }, options));
    if (before.length === 1) await withoutArchive(() => thursday(env.STORE)); else await killedUnsaved(provider, [], thursday);
  }
  const bought = panelCalls(provider.calls), run = weekly(terms(2), true);
  const collect = (number: number, more = {}) => run(monday, provider.fetchImpl, { scheduledAssets: new Map([[CUT, reports]]), collection: { ...part(monday, number), ...more } });
  const list = vi.spyOn(env.RAW_SIGNALS, 'list').mockRejectedValue(new Error('Synthetic listing failure'));
  try {
    // The first part ends after the rankings that are bought first.
    expect(await collect(1, { personWaiting: () => Promise.resolve(provider.calls.some(({ url }) => url.endsWith('/ranked_keywords/live'))) })).toMatchObject({ attempted: 1, succeeded: 1, unfinished: 1 });
    expect(await collect(2)).toMatchObject(does === 'buys' ? { attempted: 1, succeeded: 1, unfinished: 0 } : { attempted: 0, unfinished: 1, backOff: true });
  } finally { list.mockRestore(); }
  expect(panelCalls(provider.calls)).toBe(bought + (does === 'buys' ? 4 : 0));
  if (does === 'buys') return;
  expect(await collect(3)).toMatchObject({ attempted: 0, unfinished: 0, repairDiscoveryFailed: true });
  await run('2026-12-29T12:15:00Z', provider.fetchImpl, {}, runDataForSeoRecovery);
  expect((await cutReports()).at(-1)).toEqual(unmarked('2026-12-24', bought));
  expect(panelCalls(provider.calls)).toBe(bought);
});

it('finishes a half-bought panel on the last day of its term, also when the listing fails', async () => {
  await tracking(terms(2));
  const provider = connected(), run = weekly([...terms(2), parking('2026-12-22')], true);
  await run('2026-12-21T12:45:00Z', stoppedAfter(provider, 4));
  const list = vi.spyOn(env.RAW_SIGNALS, 'list').mockRejectedValue(new Error('Synthetic listing failure'));
  try { await run('2026-12-22T12:15:00Z', provider.fetchImpl, {}, runDataForSeoRecovery); } finally { list.mockRestore(); }
  expect(await cutReports()).toContainEqual(unmarked('2026-12-21', 6));
  expect(panelCalls(provider.calls)).toBe(6);
});

it('restores every answer of a killed run when the storage lists them on several pages', async () => {
  await tracking(terms(2));
  const provider = connected();
  // The folder of the other report comes first in the list.
  for (const report of ['ranked-keywords', 'serp-panel']) {
    await killedUnsaved(provider, [], store => weekly(terms(2), true)('2026-12-21T12:45:00Z', provider.fetchImpl, { scheduledAssets: new Map([[CUT, [report]]]) },
      (own, options) => runDataForSeoDumps({ ...own, STORE: store }, options)));
  }
  const bought = provider.calls.length;
  await onePerPage(() => weekly(terms(2), true)('2026-12-22T12:15:00Z', provider.fetchImpl, {}, runDataForSeoRecovery));
  expect(await cutReports()).toEqual([unmarked('2026-12-21', 4)]);
  expect(provider.calls).toHaveLength(bought);
});

it('restores the newest list of a day whole when the answers of all its lists together pass the size of one report', async () => {
  await tracking(terms(2));
  const provider = connected(), newest = ['meadow parking', 'meadow opening hours', 'meadow term 1'];
  for (const [hour, queries] of [['12', terms(2)], ['15', newest]] as const) {
    await withoutArchive(() => weekly([...queries], true)(`2026-12-21T${hour}:45:00Z`, provider.fetchImpl));
  }
  const bought = panelCalls(provider.calls);
  expect(bought).toBe(8);
  const get = env.RAW_SIGNALS.get.bind(env.RAW_SIGNALS);
  // Five of them fill a report.
  const large = vi.spyOn(env.RAW_SIGNALS, 'get').mockImplementation((async (key: string) => {
    const saved = await get(key);
    return saved && key.includes(DATAFORSEO_CHECKPOINT_PREFIX + '/') ? new Proxy(saved, { get: (object, name) => name === 'size' ? 6 * 1024 * 1024
      : name === 'text' ? () => object.text() : Reflect.get(object, name, object) }) : saved;
  }) as typeof get);
  try { await weekly(newest, true)('2026-12-22T12:15:00Z', provider.fetchImpl, {}, runDataForSeoRecovery); } finally { large.mockRestore(); }
  expect((await cutReports()).at(-1)).toEqual(unmarked('2026-12-21', 6));
  expect(panelCalls(provider.calls)).toBe(bought);
});

it.each([
  ['the next day', {}, unmarked('2026-12-21', 4)],
  ['when the cap has no room left', { monthlyCapUsd: 0.001 }, unmarked('2026-12-21', 4)],
  ['after a day without a login', { login: '' }, unmarked('2026-12-21', 4)],
] as const)('buys nothing on a standalone server for a panel that only could not be stored, when a term was added since: %s', async (when, more, restored) => {
  const provider = connected(), before = standalone(terms(2)), added = standalone(terms(3));
  await withoutArchive(() => before(runDataForSeoDumps, '2026-12-21T12:45:00Z', provider.fetchImpl));
  const recover = (own: Partial<Parameters<typeof runDataForSeoDumps>[1]>): typeof runDataForSeoDumps => (on, options) => runDataForSeoRecovery(on, { ...options, ...own });
  await added(recover(more), '2026-12-22T12:15:00Z', provider.fetchImpl);
  if (when === 'after a day without a login') {
    expect(await cutReports()).toHaveLength(1);
    await added(runDataForSeoRecovery, '2026-12-23T12:15:00Z', provider.fetchImpl);
  }
  expect((await cutReports()).slice(1)).toEqual([restored]);
  await added(runDataForSeoRecovery, '2026-12-24T12:15:00Z', provider.fetchImpl);
  expect(panelCalls(provider.calls)).toBe(4);
});

it.each([[false, 'this'], [true, 'this'], [false, 'an earlier']] as const)(
  'restores a panel as incomplete when the paid answers of a term that was added the same day were lost (customer server: %s, answers saved by %s version)', async (hosted, version) => {
    if (hosted) await tracking(terms(2));
    const provider = connected(), before = terms(2), after = [...before, 'meadow parking'];
    const collect = (queries: string[], iso: string, runs = runDataForSeoDumps) => (store: WorkspaceStore) => hosted
      ? weekly(queries, true)(iso, provider.fetchImpl, {}, (own, options) => runs({ ...own, STORE: store }, options)) : standalone(queries)(runs, iso, provider.fetchImpl, store);
    await withoutArchive(() => collect(before, '2026-12-21T12:45:00Z')(env.STORE));
    await killedUnsaved(provider, ['mobile', 'desktop'], collect(after, '2026-12-21T15:45:00Z'));
    if (version === 'an earlier') await withoutPlans();
    expect(panelCalls(provider.calls)).toBe(6);
    expect((await collect(after, '2026-12-22T12:15:00Z', runDataForSeoRecovery)(env.STORE)).outcomes).toMatchObject([{ reportDate: '2026-12-21', status: 'success' }]);
    expect((await cutReports()).slice(1)).toEqual(hosted ? incomplete('2026-12-21', 4) : withoutLostAnswer('2026-12-21', 4));
    expect(panelCalls(provider.calls)).toBe(6);
  });

it.each([
  ['buys what the list still missed when the failing storage had ended the run', 3, null, 2, withoutLostAnswer('2026-12-21', 3)],
  ['does not ask again for a search that DataForSEO had failed', 0, 'meadow term 1', 0, withoutLostAnswer('2026-12-21', 4)],
] as const)('goes on with the list of a panel that only could not be stored on a standalone server, and leaves out a term that was added since: %s', async (_, unsaved, fails, more, restored) => {
  const provider = connected(), put = env.RAW_SIGNALS.put.bind(env.RAW_SIGNALS);
  const answers = ((input, init) => fails && String(init?.body).includes(`"${fails}"`)
    ? Promise.resolve(Response.json({ status_code: 20000, cost: 0, tasks: [{ status_code: 50000, status_message: 'Internal Error.', cost: 0, result: null }] })) : provider.fetchImpl(input, init)) as typeof fetch;
  let saves = 0;
  const storage = vi.spyOn(env.RAW_SIGNALS, 'put').mockImplementation((key, value, options) =>
    key.includes(DATAFORSEO_CHECKPOINT_PREFIX + '/') && (unsaved === 0 || ++saves === 1) ? put(key, value, options) : Promise.reject(new Error('Synthetic storage failure')));
  try { expect((await standalone(terms(3))(runDataForSeoDumps, '2026-12-21T12:45:00Z', answers)).outcomes).toMatchObject([{ errorCode: LOCAL_STORE_FAILED }]); }
  finally { storage.mockRestore(); }
  const bought = panelCalls(provider.calls);
  expect(bought).toBe(4);
  for (const day of ['22', '23']) await standalone(terms(4))(runDataForSeoRecovery, `2026-12-${day}T12:15:00Z`, provider.fetchImpl);
  expect((await cutReports()).slice(1)).toEqual(restored);
  expect(provider.calls.filter(({ task }) => task.keyword === 'meadow term 3')).toEqual([]);
  expect(panelCalls(provider.calls)).toBe(bought + more);
});

it.each([
  ['the monthly cap', { monthlyCapUsd: 0.001 }, null, 'budget_exhausted'],
  ['a lost network', {}, cutUplink, null],
  ['missing credit', {}, () => outOfCredit, 'dataforseo_http_402'],
] as const)('keeps to the list of a panel that could not be stored on a standalone server after %s stopped a recovery of it', async (_, more, cut, recorded) => {
  const provider = connected(), put = env.RAW_SIGNALS.put.bind(env.RAW_SIGNALS);
  let saves = 0;
  const storage = vi.spyOn(env.RAW_SIGNALS, 'put').mockImplementation((key, value, options) =>
    key.includes(DATAFORSEO_CHECKPOINT_PREFIX + '/') && ++saves === 1 ? put(key, value, options) : Promise.reject(new Error('Synthetic storage failure')));
  // Three answers that it cannot save end the run before it comes to the last two searches.
  try { await standalone(terms(3))(runDataForSeoDumps, '2026-12-21T12:45:00Z', provider.fetchImpl); } finally { storage.mockRestore(); }
  expect(panelCalls(provider.calls)).toBe(4);
  const run = standalone(terms(5));
  await run((on, options) => runDataForSeoRecovery(on, { ...options, ...more }), '2026-12-22T12:15:00Z', cut ? cut(provider.fetchImpl) as typeof fetch : provider.fetchImpl);
  expect(panelCalls(provider.calls)).toBe(4);
  expect((await cutReports()).map(({ code }) => code)).toEqual([LOCAL_STORE_FAILED, ...(recorded ? [recorded] : [])]);
  expect((await run(runDataForSeoRecovery, '2026-12-23T12:15:00Z', provider.fetchImpl)).outcomes).toMatchObject([{ reportDate: '2026-12-21', status: 'success' }]);
  expect(panelCalls(provider.calls)).toBe(6);
  expect(provider.calls.filter(({ task }) => ['meadow term 3', 'meadow term 4'].includes(String(task.keyword)))).toEqual([]);
  expect((await cutReports()).slice(-2)).toEqual(withoutLostAnswer('2026-12-21', 3));
});

it.each([false, true])('gives up a panel whose answers are too large for one report once, and buys the next week’s (after a failed read: %s)', async (failedRead) => {
  await tracking(terms(3));
  const provider = connected(), run = weekly(terms(3), true);
  await withoutArchive(() => run('2026-12-21T12:45:00Z', provider.fetchImpl));
  expect(panelCalls(provider.calls)).toBe(6);
  if (failedRead) {
    expect((await unreadable(() => run('2026-12-22T12:15:00Z', provider.fetchImpl, {}, runDataForSeoRecovery))).outcomes).toMatchObject([{ errorCode: LOCAL_STORE_FAILED }]);
  }
  const get = env.RAW_SIGNALS.get.bind(env.RAW_SIGNALS), padding = 'x'.repeat(6 * 1024 * 1024);
  let reads = 0;
  const large = vi.spyOn(env.RAW_SIGNALS, 'get').mockImplementation((async (key: string) => {
    const saved = await get(key);
    if (!saved || !key.includes(`${DATAFORSEO_CHECKPOINT_PREFIX}/${CUT}/2026-12-21/`)) return saved;
    reads += 1;
    const answer = await saved.json<{ page: { response: Record<string, unknown> } }>();
    answer.page.response.padding = padding;
    return new Proxy(saved, { get: (object, name) => name === 'text' ? () => Promise.resolve(JSON.stringify(answer)) : Reflect.get(object, name, object) });
  }) as typeof get);
  try {
    expect((await run('2026-12-23T12:15:00Z', provider.fetchImpl, {}, runDataForSeoRecovery)).outcomes)
      .toMatchObject([{ reportDate: '2026-12-21', errorCode: DATAFORSEO_UNRECOVERABLE_ERROR }]);
    // Each answer once to learn what is saved, and then no further than the one that passes the limit.
    expect(reads).toBe(6 + 6);
    expect(await run('2026-12-24T12:15:00Z', provider.fetchImpl, {}, runDataForSeoRecovery)).toMatchObject(nothingToDo);
    const monday = await run('2026-12-28T12:45:00Z', provider.fetchImpl);
    expect(monday.outcomes).toMatchObject([{ reportDate: '2026-12-28', status: 'success' }]);
    expect(monday.repairDiscoveryFailed).toBeUndefined();
    expect(reads).toBe(6 + 6);
  } finally { large.mockRestore(); }
  expect(panelCalls(provider.calls)).toBe(12);
  expect((await cutReports()).filter(({ code }) => code === DATAFORSEO_UNRECOVERABLE_ERROR)).toHaveLength(1);
});

/** While `work` runs, the storage says of every list that it goes on, at the position that `next` names. */
async function endlessList<T>(next: (page: number) => string | undefined, work: () => Promise<T>): Promise<T> {
  const list = env.RAW_SIGNALS.list.bind(env.RAW_SIGNALS);
  let page = 0;
  const pages = vi.spyOn(env.RAW_SIGNALS, 'list').mockImplementation((async (options?: R2ListOptions) => {
    // Ends a list that the collector would read for ever, which the count below then shows.
    if (++page > 50) throw new Error('Synthetic end of the list');
    return { ...await list({ prefix: options?.prefix, delimiter: options?.delimiter }), truncated: true, cursor: next(page) };
  }) as typeof list);
  try { return await work(); } finally {
    pages.mockRestore();
    expect(page).toBeLessThan(50);
  }
}

it.each([
  ['repeats its position', true, () => 'same'], ['names no position', true, () => undefined],
  ['repeats its position', false, () => 'same'], ['goes back and forth', false, (page: number) => ['here', 'there'][page % 2]],
] as const)('treats a list of the storage that %s as one that cannot be read (customer server: %s)', async (_, hosted, next) => {
  if (hosted) await tracking(terms(2));
  const provider = connected(), run = hosted ? weekly(terms(2), true) : null, own = standalone(terms(2));
  await withoutArchive(() => run ? run('2026-12-21T12:45:00Z', provider.fetchImpl) : own(runDataForSeoDumps, '2026-12-21T12:45:00Z', provider.fetchImpl));
  const recover = (iso: string) => run ? run(iso, provider.fetchImpl, {}, runDataForSeoRecovery) : own(runDataForSeoRecovery, iso, provider.fetchImpl);
  expect(await endlessList(next, () => recover('2026-12-22T12:15:00Z'))).toMatchObject({ attempted: 0, repairDiscoveryFailed: true });
  expect((await recover('2026-12-23T12:15:00Z')).outcomes).toMatchObject([{ reportDate: '2026-12-21', status: 'success', costUsd: 0 }]);
  expect(panelCalls(provider.calls)).toBe(4);
});

it.each([true, false])('stops in the middle of a list of the storage that never ends (customer server: %s)', async (hosted) => {
  if (hosted) await tracking(terms(2));
  const provider = connected(), stop = new AbortController(), run = hosted ? weekly(terms(2), true) : null, own = standalone(terms(2));
  await withoutArchive(() => run ? run('2026-12-21T12:45:00Z', provider.fetchImpl) : own(runDataForSeoDumps, '2026-12-21T12:45:00Z', provider.fetchImpl));
  let last = 0;
  const next = (page: number) => {
    last = page;
    if (page === 3) stop.abort();
    return `page ${page}`;
  };
  await expect(endlessList(next, () => run ? run('2026-12-22T12:15:00Z', provider.fetchImpl, { signal: stop.signal }, runDataForSeoRecovery)
    : own((on, options) => runDataForSeoRecovery(on, { ...options, signal: stop.signal }), '2026-12-22T12:15:00Z', provider.fetchImpl))).rejects.toMatchObject({ name: 'AbortError' });
  expect(last).toBe(3);
  expect(await cutReports()).toHaveLength(1);
});
