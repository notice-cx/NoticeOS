// A customer server's own schedule, journal and paid collector, against a
// private Postgres, an invented DataForSEO and a clock the test moves. Nothing
// here can reach a network: the bundled Worker's `fetch` is the invented one.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { mock } from 'node:test';
import { pathToFileURL } from 'node:url';
import { CUSTOMER_COLLECTION_HEALTH_URL } from '../customer-collection.mts';
import { customerCollectionPolicy } from '../customer-collection-policy.mts';
import { DATAFORSEO_ACCOUNT_PATH, DATAFORSEO_ORIGIN, DATAFORSEO_QUEUE_PATHS, DATAFORSEO_REPORT_PATHS } from '../customer-dataforseo-egress.mts';
import { createCustomerSchedules } from '../customer-schedule-tick.mjs';
import { startPlan } from '../start.mjs';
import { openDevelopmentStart } from '../start-development.mjs';
import { sealedProviderSql } from '../test-fixtures/customer-backup.mjs';
import { REPO_ROOT } from '../test-config-isolation.mts';
import { availableCustomerPort } from './customer-ports.mjs';

const MINUTE = 60_000;
const SEARCHES = [DATAFORSEO_REPORT_PATHS.panel, DATAFORSEO_REPORT_PATHS.aiMode].map(report => '/v3' + report);

/** The real scheduling entrypoint, bundled for Node. With `live`, the switch is turned back, and each
 * search is answered in the call that asks for it. */
async function loadCustomerSchedule(root, live) {
  const ingest = createRequire(path.join(REPO_ROOT, 'workers/ingest/package.json'));
  const { build } = createRequire(ingest.resolve('wrangler/package.json'))('esbuild');
  const outfile = path.join(root, 'customer-schedule.mjs');
  await build({ absWorkingDir: REPO_ROOT, outfile, bundle: true, platform: 'node', format: 'esm', target: 'node24', logLevel: 'silent',
    stdin: { resolveDir: path.join(REPO_ROOT, 'workers/ingest/src'), loader: 'ts',
      contents: "export { CustomerSchedule } from './customer-schedule.ts'; export { forgetIsolateState } from './isolate-state.ts';" },
    plugins: [{ name: 'fixture', setup(builder) {
      if (live) builder.onLoad({ filter: /contract\/src\/search-terms\.mts$/ }, args => {
        const [before, after, ...rest] = readFileSync(args.path, 'utf8').split("SERP_PANEL_DELIVERY: SerpPanelDelivery = 'queue'");
        assert.ok(after !== undefined && rest.length === 0);
        return { loader: 'ts', contents: `${before}SERP_PANEL_DELIVERY: SerpPanelDelivery = 'live'${after}` };
      });
      builder.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: 'workers', namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
        contents: 'export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }' }));
      builder.onResolve({ filter: /config\/[^/]+\.json$/ }, args => {
        const resolved = path.resolve(args.resolveDir, args.path);
        if (path.dirname(resolved) === path.join(REPO_ROOT, 'config')) return { path: path.join(REPO_ROOT, 'workers/ingest/test/fixture-config', path.basename(resolved)) };
      });
    } }],
    banner: { js: 'import { createRequire as fixtureRequire } from "node:module"; const require = fixtureRequire(import.meta.url);' } });
  return import(pathToFileURL(outfile));
}

/** Time the test moves. Every wait of five minutes or more runs on it; shorter
 * ones, the database driver's among them, stay real. */
function movedClock(startAt) {
  const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  const waits = new Set();
  let at = startAt;
  mock.timers.enable({ apis: ['Date'], now: startAt });
  globalThis.setTimeout = (work, delay = 0, ...rest) => {
    if (delay < 5 * MINUTE) return real.setTimeout(work, delay, ...rest);
    const wait = { due: at + delay, work: () => work(...rest), ref() { return wait; }, unref() { return wait; } };
    waits.add(wait);
    return wait;
  };
  globalThis.clearTimeout = wait => waits.delete(wait) ? undefined : real.clearTimeout(wait);
  return {
    now: () => at,
    /** Moves to `until`, stopping at each whole minute for `onMinute`. */
    async moveTo(until, onMinute) {
      while (at < until) {
        const minute = Math.floor(at / MINUTE) * MINUTE + MINUTE;
        at = Math.min(until, minute, ...Array.from(waits, wait => Math.max(at, wait.due)));
        mock.timers.setTime(at);
        for (const wait of waits) if (wait.due <= at) { waits.delete(wait); wait.work(); }
        if (at === minute) await onMinute?.();
      }
    },
    restore() { Object.assign(globalThis, real); mock.timers.reset(); },
  };
}

/** One customer server from `startAt`. `sites` maps each site to how many
 * searches it tracks; each search is bought once on a phone and once on a
 * desktop. `answer` may replace the provider's answer to one paid call, and
 * `part` the paid Worker's answer to one part of a collection. `briefings`
 * connects a model, so that a person may ask for a briefing. `live` turns the
 * switch from DataForSEO's queue back to live searches. */
export async function openPaidSchedule(root, options) {
  const db = await openDevelopmentStart(startPlan({ dir: path.join(root, 'customer'), port: await availableCustomerPort() }), { profile: 'hosted' });
  const clock = movedClock(options.startAt), globalFetch = globalThis.fetch;
  const release = async () => {
    globalThis.fetch = globalFetch;
    clock.restore();
    await db.close();
  };
  try { return await paidSchedule(root, db, clock, release, options); }
  catch (error) { await release(); throw error; }
}

async function paidSchedule(root, db, clock, release, { startAt, sites, families = ['serp-panel'], cap = 25, searchMs = 81_000, otherMs = 5_000,
  schedules = {}, answer = () => undefined, part = () => undefined, googleArchives = 0, briefings = false, live = false }) {
  const binding = { workspaceId: randomUUID(), serviceId: randomUUID() }, ws = binding.workspaceId;
  const credentialsKey = randomBytes(32).toString('base64'), connectionId = randomUUID();
  const names = Object.keys(sites), objects = new Map(), purchases = [], runs = [], log = [];
  const panel = { assets: Object.fromEntries(names.map(site => [site, {
    queries: Array.from({ length: sites[site] }, (_, index) => `${site.split('.')[0]} term ${index + 1}`) }])) };
  const saveDocument = (key, body) => db.cluster.run(`INSERT INTO noticeos.config_documents(workspace_id,document_key,body,version,updated_by,updated_at)
    VALUES (:'ws'::uuid,:'key',:'body'::json,1,'fixture',now())
    ON CONFLICT (workspace_id,document_key) DO UPDATE SET body=EXCLUDED.body, version=noticeos.config_documents.version+1`,
  { vars: { ws, key, body: JSON.stringify(body) } });
  db.cluster.run(`INSERT INTO noticeos.workspaces(workspace_id,slug,display_name,status) VALUES (:'ws'::uuid,'fixture','Fixture','active');
    INSERT INTO noticeos_platform.workspace_service_grants(service_id,workspace_id,actions,created_at,expires_at)
      VALUES (:'service'::uuid,:'ws'::uuid,'{workflows.run}',now(),now()+interval '30 days');`, { vars: { ws, service: binding.serviceId } });
  names.forEach((site, index) => db.cluster.run(`INSERT INTO noticeos.assets(workspace_id,asset_id,display_name,domain,status,list_position)
    VALUES (:'ws'::uuid,:'site',:'site',:'site','live',:'position'::int)`, { vars: { ws, site, position: index + 1 } }));
  const setSchedules = value => saveDocument('constants', { os_time_zone: 'UTC', monthly_caps: { data_usd: cap },
    flag_defaults: { alpha: 0.01, max_window_days: 14 }, schedules: value });
  setSchedules(schedules);
  saveDocument('integrations', { catalog: [], assets: {} });
  saveDocument('serp-panel', panel);
  saveDocument('ga4-custom-dimensions', { assets: {} });
  db.cluster.run(sealedProviderSql(ws, credentialsKey, 'dataforseo', { DATAFORSEO_LOGIN: 'fixture', DATAFORSEO_PASSWORD: 'fixture' }, connectionId));
  if (googleArchives) db.cluster.run(sealedProviderSql(ws, credentialsKey, 'google', { GOOGLE_REFRESH_TOKEN: 'fixture' }));
  if (briefings) db.cluster.run(sealedProviderSql(ws, credentialsKey, 'local-model', { LOCAL_MODEL_API_KEY: 'fixture' }));
  // The database's own clock is the real one. A connection saved after a
  // collection does not count it, so these are saved as the test's time starts.
  db.cluster.run(`UPDATE noticeos.integration_connections SET created_at=:'at'::timestamptz, updated_at=:'at'::timestamptz WHERE workspace_id=:'ws'::uuid`,
    { vars: { ws, at: new Date(startAt).toISOString() } });
  const approve = approved => customerCollectionPolicy({ googleDaily: googleArchives > 0, extendedArchives: googleArchives > 0,
    models: briefings ? [{ workspaceId: ws, baseUrl: 'https://model.example.com/v1/' }] : [], paidDataForSeo: [{ workspaceId: ws, connectionId,
    secretVersion: 1, approvedMonthlyCapUsd: cap, weekly: true, recovery: true, assets: names.map(asset => ({ asset, families: approved[asset] ?? families })) }] });
  let policy = approve({});
  const bucket = {
    async put(key, value, options = {}) {
      const bytes = Buffer.from(typeof value === 'string' ? value : new Uint8Array(value.buffer ?? value, value.byteOffset ?? 0, value.byteLength));
      objects.set(key, { bytes, customMetadata: options.customMetadata ?? {} });
      return { key, size: bytes.length };
    },
    async head(key) { const saved = objects.get(key); return saved ? { key, size: saved.bytes.length, customMetadata: saved.customMetadata } : null; },
    async get(key) {
      const saved = objects.get(key);
      return saved ? { key, size: saved.bytes.length, customMetadata: saved.customMetadata, text: async () => saved.bytes.toString(),
        arrayBuffer: async () => Uint8Array.from(saved.bytes).buffer } : null;
    },
    async delete(keys) { for (const key of [keys].flat()) objects.delete(key); },
    async list({ prefix }) {
      const keys = [...objects.keys()].filter(key => key.startsWith(prefix));
      return { objects: keys.map(key => ({ key })), delimitedPrefixes: [...new Set(keys.map(key => prefix + key.slice(prefix.length).split('/')[0] + '/'))] };
    },
  };
  const { CustomerSchedule, forgetIsolateState } = await loadCustomerSchedule(root, live);
  const killed = [], queue = new Map();
  let current, died, parts = 0;
  const spend = ms => clock.moveTo(clock.now() + ms, () => current?.tick());
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin === DATAFORSEO_ORIGIN && url.pathname === DATAFORSEO_ACCOUNT_PATH) return Response.json({ status_code: 20000, money: { balance: 40 } });
    if (url.origin !== DATAFORSEO_ORIGIN) return new Response(null, { status: 204 });
    const path = url.pathname.slice('/v3'.length), free = result => Response.json({ status_code: 20000, cost: 0, tasks: [{ cost: 0, ...result }] });
    const handed = path.startsWith(DATAFORSEO_QUEUE_PATHS.result) ? queue.get(path.slice(DATAFORSEO_QUEUE_PATHS.result.length)) : undefined;
    if (handed) return clock.now() < handed.readyAt ? free({ status_code: 40602, result: null }) : free({ status_code: 20000, result: handed.result });
    const [task] = JSON.parse(init.body), search = SEARCHES.includes(url.pathname);
    if (path === DATAFORSEO_QUEUE_PATHS.accepted) return free({ status_code: 20000, result: Array.from(queue, ([id, { tag, readyAt }]) => ({ id, readyAt, metadata: { tag } }))
      .filter(({ readyAt }) => clock.now() >= readyAt) });
    const call = { site: task.tag.split(':')[0], report: task.tag.split(':')[1], request: `${url.pathname} ${init.body}`, at: clock.now(), index: purchases.length };
    purchases.push(call);
    const aborted = new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
    aborted.catch(() => {});
    await Promise.race([spend(search ? searchMs : otherMs), aborted]);
    init.signal?.throwIfAborted();
    const other = await answer(call);
    init.signal?.throwIfAborted();
    if (other instanceof Error) throw other;
    const result = [{ items_count: 1, items: [{ type: 'organic', rank_group: 1, rank_absolute: 1, domain: call.site, url: `https://${call.site}/` }] }];
    if (!other && path === DATAFORSEO_QUEUE_PATHS.handIn) {
      const id = randomUUID();
      queue.set(id, { tag: task.tag, readyAt: clock.now() + 5 * MINUTE, result });
      return Response.json({ status_code: 20000, cost: 0.0024, tasks: [{ id, status_code: 20100, cost: 0.0024, result: null }] });
    }
    const cost = search ? 0.004 : 0.02;
    return other ?? Response.json({ status_code: 20000, cost, tasks: [{ status_code: 20000, cost, result }] });
  };
  const env = { NOTICEOS_WORKSPACE_PROFILE: 'hosted', NOTICEOS_SCHEDULE_GRANT_DB: { connectionString: db.grantConnectionString },
    NOTICEOS_WORKSPACE_DATABASE_URL: db.address, NOTICEOS_CUSTOMER_COLLECTION: JSON.stringify(policy), NOTICEOS_CUSTOMER_PAID_SCHEDULE: true,
    CREDENTIALS_KEY: credentialsKey, RAW_SIGNALS: bucket,
    NOTICEOS_PERSON_WAITING: { fetch: async url => Response.json({ waiting: current?.personWaiting(new URL(url).pathname.slice(1)) === true }) } };
  const paidWorker = { fetch: async request => await part(++parts) ?? new CustomerSchedule({}, env).fetch(request) };
  // Every other job is an invented one that takes a few seconds.
  const worker = { async fetch(request) {
    if (request.url.endsWith('google-archive-targets')) return Response.json(names.map(asset => ({ asset, provider: 'ga4' })));
    const { job, occurrence } = await request.json(), asked = occurrence.startsWith('manual/');
    runs.push({ job, due: asked ? null : Date.parse(occurrence.split('/')[0]), at: clock.now(), ...(asked ? { asked } : {}) });
    await spend(otherMs);
    return Response.json({ outcome: 'ran', ...(asked ? { missing: [] } : {}) });
  } };
  const archives = () => db.cluster.sql(`SELECT asset_id AS site,report,status,error_code,error_message,provider_rows::int AS rows,cost_usd::text AS cost,report_date::text AS date
    FROM noticeos.archive_runs WHERE integration='dataforseo' ORDER BY run_seq`);
  const own = (job, extra = {}) => ({ async run({ scheduledAt } = {}) {
    runs.push({ job, due: scheduledAt ? Date.parse(scheduledAt) : null, at: clock.now() });
    await spend(otherMs);
    return { outcome: 'ran', ...extra };
  } });
  const reports = { async run({ asset, scheduledAt }) {
    const collected = archives().filter(row => row.site === asset && row.status === 'success').reduce((sum, row) => sum + Number(row.rows), 0);
    runs.push({ job: 'panel-refresh', asset, collected, due: Date.parse(scheduledAt), at: clock.now() });
    await spend(otherMs);
    return { outcome: 'ran' };
  }, targets: async () => [{ job: 'panel-refresh', schedule: { enabled: true, cron: '10 13 * * *' }, assets: names }] };
  const backup = { ...own('backup', { ok: true }), operatorNotice: () => null, ownerless: async () => false };
  /** The app starts, as after a restart, with `resumeSince` as its settings file's date.
   * `approved` maps a site to the reports that the settings name for it from now on. */
  const start = async ({ resumeSince = startAt, approved } = {}) => {
    if (approved) {
      policy = approve(approved);
      env.NOTICEOS_CUSTOMER_COLLECTION = JSON.stringify(policy);
    }
    forgetIsolateState();
    died = Promise.withResolvers();
    current = createCustomerSchedules({ workspaces: [binding], connectionString: db.address, grantConnectionString: db.grantConnectionString,
      worker, paidWorker, reports, backup, collection: policy, now: clock.now, resumeSince, backupResumeSince: resumeSince,
      effectLimits: { backup: 4 * MINUTE, report: 4 * MINUTE }, log: line => log.push({ ...line, at: clock.now() }) });
    await current.tick();
  };
  const running = async until => {
    const idle = () => current && Promise.race([current.whenIdle(), died.promise]);
    while (clock.now() < until) {
      await idle();
      if (clock.now() < until) await clock.moveTo(Math.min(until, Math.floor(clock.now() / MINUTE) * MINUTE + MINUTE), () => current?.tick());
    }
    await idle();
  };
  return { db, clock, binding, purchases, runs, log, objects, env, start, running, saveDocument, setSchedules, panel,
    get schedules() { return current; },
    /** The app is told to stop, as an update does. */
    stop: () => current.close(),
    /** The app's process is gone: the paid call that awaits this never ends, and nothing more is written. */
    kill() {
      const app = current, gone = Promise.withResolvers();
      killed.push({ app, end: () => gone.reject(new Error('The process is gone.')) });
      current = undefined;
      died.resolve();
      return gone.promise;
    },
    /** One run as another process left it in the journal. */
    record: (job, occurrence, state, { version = '0'.repeat(64), attempt = 1, step = null } = {}) => db.cluster.run(`INSERT INTO noticeos.hosted_job_occurrences
        (workspace_id,lane,occurrence,service_id,definition_hash,input_hash,state,attempt,lease_id,lease_expires_at,effect_step)
      VALUES (:'ws'::uuid,:'job',:'occurrence',:'service'::uuid,:'version',repeat('0',64),:'state',:'attempt'::int,gen_random_uuid(),
        clock_timestamp()+interval '10 minutes',NULLIF(:'step',''))`,
    { vars: { ws, job, occurrence, service: binding.serviceId, version, state, attempt, step: step ?? '' } }),
    /** The Worker's own answer to a run of that name. */
    async ask(job, occurrence) {
      const own = job.startsWith('dataforseo') ? env : { ...env, NOTICEOS_CUSTOMER_PAID_SCHEDULE: undefined };
      const response = await new CustomerSchedule({}, own).fetch(new Request('https://scheduler.internal/collect', { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...binding, job, asset: null, occurrence }) }));
      return response.status;
    },
    /** How each source's collection stands, as a report reads it. */
    async health() {
      const response = await new CustomerSchedule({}, { ...env, NOTICEOS_CUSTOMER_PAID_SCHEDULE: undefined }).fetch(new Request(CUSTOMER_COLLECTION_HEALTH_URL,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(binding) }));
      return (await response.json()).items;
    },
    rows: sql => db.cluster.sql(sql),
    archives,
    /** Every paid request, by how often it was sent. */
    repeated: () => Object.entries(Object.groupBy(purchases, call => call.request)).filter(([, calls]) => calls.length > 1).map(([request]) => request),
    async close() {
      for (const { end } of killed) end();
      try { await Promise.all([current, ...killed.map(({ app }) => app)].map(app => app?.close())); } finally { await release(); }
    } };
}

/** The longest wait of each other job behind its due time, in minutes. */
export function longestWaits(runs, since) {
  return Object.fromEntries(Object.entries(Object.groupBy(runs.filter(run => run.due !== null && run.due >= since), run => run.job))
    .map(([job, list]) => [job, Math.round(Math.max(...list.map(run => run.at - run.due)) / 6_000) / 10]));
}

