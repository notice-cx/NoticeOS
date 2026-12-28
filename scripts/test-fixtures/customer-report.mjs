import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { openWorkspaceStore } from '../../packages/postgres/src/store.mjs';
import { customerErasedFiles } from '../customer-erased-files.mjs';
import { readCustomerCollectionHealth } from '../customer-schedule-tick.mjs';
import { agentToken } from './customer-analysis-assignment.mjs';

const asset = 'fixture-app';
const reportMs = 60_000 * Math.floor(Date.now() / 60_000);

function archives(workspaceId, count, revision = false) {
  return Array.from({ length: count }, (_, offset) => {
    const integration = offset % 2 ? 'ga4' : 'gsc';
    const report = integration === 'ga4' ? 'pages-screens' : 'query';
    const found = revision ? 31 : (offset % 15) + 1;
    const reportDate = new Date(reportMs - (Math.floor(offset / 2) + 1) * 86400_000).toISOString().slice(0, 10);
    const collectedAt = `${reportDate}T12:00:00.000Z`;
    const rows = Array.from({ length: 40 }, (_, index) => integration === 'ga4'
      ? { dimensionValues: [{ value: `/topic-${index}` }], metricValues: [{ value: String(found + index) }] }
      : { keys: [`vegetable soup ${index}`], impressions: 400 + index, clicks: found + index, ctr: 0.05, position: 3.7 });
    const response = integration === 'ga4' ? { dimensionHeaders: [{ name: 'unifiedPagePathScreen' }],
      metricHeaders: [{ name: 'screenPageViews' }], rows } : { rows };
    const body = JSON.stringify({ schemaVersion: 1, asset, integration, report, reportDate, collectedAt,
      dataState: 'provider-final', providerRows: rows.length, providerTruncated: false,
      pages: [{ request: { dimensions: ['query'] }, response }] });
    const compressed = gzipSync(body), hash = createHash('sha256').update(body).digest('hex');
    const key = `workspaces/${workspaceId}/raw/google/${integration}/${asset}/${report}/${reportDate}/${hash}.json.gz`;
    return { key, hash, bytes: compressed.byteLength, compressed, report, integration, date: reportDate };
  });
}

function storeArchiveManifest(db, workspaceId, rows) {
  db.cluster.run(`INSERT INTO noticeos.archive_objects(workspace_id,object_key,content_sha256,object_bytes,first_stored_at)
      SELECT :'workspace'::uuid,key,hash,bytes,now() FROM jsonb_to_recordset(:'rows'::jsonb)
      AS x(key text,hash text,bytes integer);
    INSERT INTO noticeos.archive_runs(workspace_id,run_id,asset_id,integration,report,credential_ref,property_ref,report_date,
      requested_at,finished_at,status,data_state,schema_version,provider_rows,request_count,provider_truncated,object_seq,cost_state)
      SELECT :'workspace'::uuid,x.hash,:'asset',x.integration,x.report,'fixture','fixture',x.date,now(),now(),
      'success','provider-final',1,40,1,false,obj.object_seq,'unknown' FROM jsonb_to_recordset(:'rows'::jsonb)
      AS x(key text,hash text,integration text,report text,date date) JOIN noticeos.archive_objects obj
      ON obj.workspace_id=:'workspace'::uuid AND obj.object_key=x.key;`,
  { vars: { workspace: workspaceId, asset, rows: JSON.stringify(rows.map(({ compressed, ...row }) => row)) } });
}

export function prepareCustomerReports({ db, app }) {
  const [east, west] = app.workspaces;
  for (const binding of [east, west]) {
    db.cluster.run(`UPDATE noticeos.config_documents SET body=jsonb_set(body::jsonb,'{assets}',
       jsonb_build_object(:'asset',jsonb_build_object('enabled',true)))::json
       WHERE workspace_id=:'workspace'::uuid AND document_key='signal-panels';
       UPDATE noticeos.config_documents SET body=jsonb_set(body::jsonb,'{schedules,panel-refresh}',
       jsonb_build_object('enabled',:'enabled'::boolean,'cron','* * * * *'))::json
       WHERE workspace_id=:'workspace'::uuid AND document_key='constants';`,
    { vars: { asset, workspace: binding.workspaceId, enabled: String(binding === east) } });
  }
  const source = archives(east.workspaceId, 56);
  storeArchiveManifest(db, east.workspaceId, source);
  return source;
}

export async function prepareReportObjects(bucket, input) {
  for (const row of input) await bucket.put(row.key, row.compressed);
}

export async function verifyCustomerReports({ db, app, resources, cold, t }) {
  const [east, west] = app.workspaces;
  const read = () => db.cluster.sql(`SELECT workspace_id, payload::text FROM noticeos.asset_insight_snapshots ORDER BY generated_at`);
  const first = read();
  assert.equal(first.length, 1);
  assert.equal(first[0].workspace_id, east.workspaceId);
  assert.equal(JSON.parse(first[0].payload).sourceArchiveCount, 56);
  const good = JSON.parse(first[0].payload);
  const { reports, connectionString, bucket } = resources;
  const eastStore = openWorkspaceStore(connectionString, { workspaceId: east.workspaceId });
  const westStore = openWorkspaceStore(connectionString, { workspaceId: west.workspaceId });
  try {
    const health = () => readCustomerCollectionHealth(resources.worker, east);
    assert.ok(Array.isArray(await health()));
    assert.equal(await readCustomerCollectionHealth(resources.worker, { ...east, serviceId: west.serviceId }), null);
    const input = { workspaceId: east.workspaceId, store: eastStore, asset, scheduledAt: good.generatedAt, health };
    const warm = await reports.run(input);
    assert.equal(warm.objectReads, 0);
    assert.equal(warm.publication.created, false);
    assert.deepEqual(read(), first);
    await assert.rejects(reports.run({ ...input, store: westStore }), /workspace unavailable/u);

    const revised = archives(east.workspaceId, 1, true);
    storeArchiveManifest(db, east.workspaceId, revised);
    const revisionInput = { ...input, scheduledAt: new Date(Date.parse(good.generatedAt) + 1000).toISOString() };
    await assert.rejects(reports.run(revisionInput), /HTTP 404/u);
    assert.deepEqual(read(), first);
    await prepareReportObjects(bucket, revised);
    const recovered = await reports.run(revisionInput);
    assert.equal(recovered.objectReads, 1);
    assert.equal(recovered.publication.created, true);
    assert.equal(read().length, 2);
    const journal = db.cluster.sql(`SELECT workspace_id,state FROM noticeos.hosted_job_occurrences WHERE lane='panel-refresh'`);
    assert.deepEqual(journal, [{ workspace_id: east.workspaceId, state: 'succeeded' }]);
    const root = path.join(db.customer, 'reports', east.workspaceId, 'reports', `${asset}.reports`);
    assert.ok(!readdirSync(root).some(name => name.startsWith('.staging')));
    assert.ok(!readdirSync(path.join(db.customer, 'reports', east.workspaceId, 'history', asset)).some(name => name.startsWith('.spill')));
    assert.deepEqual(readdirSync(path.join(db.customer, 'reports', east.workspaceId, 'downloads', asset)), ['manifest.json']);
    assert.ok(readdirSync(path.join(db.customer, 'reports', east.workspaceId, 'archive-cache', asset))
      .every(name => /^[a-f0-9]{64}\.cache$/u.test(name)));
    const costs = ({ elapsedMs, objectReads, objectBytes, cost }) => ({ elapsedMs, objectReads, objectBytes, ...cost });
    t.diagnostic(`Report cold ${JSON.stringify(costs(cold))}. Warm ${JSON.stringify(costs(warm))}.`);
  } finally { await Promise.all([eastStore.close(), westStore.close()]); }
}

/** One drop of Bing AI exports on the running server, read back through the
 * agent panel tools. `eastOwner` may also read `west` as a viewer. */
export async function verifyImportRebuild({ origin, db, app, eastOwner, eastInWest, westOwner, westInEast }) {
  const [east] = app.workspaces, route = '/api/integrations/bing-webmaster/ai-exports';
  const day = offset => new Date(reportMs - offset * 86400_000).toISOString().slice(0, 10);
  const call = (headers, target, body) => fetch(origin + target, { signal: AbortSignal.timeout(60_000),
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}), headers: { origin, 'content-type': 'application/json', ...headers } });
  const drop = async (exported, date, batch, more) => {
    const [year, month, number] = date.split('-').map(Number);
    const csv = exported === 'AIPageStatsReport' ? '"Page","Citations"\r\n"https://fixture.example/a","12"\r\n'
      : '"Grounding Query","Intent","Topic","Citations","Citation Share"\r\n"vegetable soup","Learn and Solve","Cooking","3","0.10%"\r\n';
    const response = await call(eastOwner, route, { file: `${asset}_${exported}_${month}_${number}_${year}.csv`,
      contentBase64: Buffer.from('\ufeff' + csv).toString('base64'), batch, more });
    return (await response.json()).outcome;
  };
  const read = async (headers, batch) => (await (await call(headers, `${route}?batch=${batch}`)).json()).rebuilds;
  const ended = async batch => {
    for (const deadline = Date.now() + 90_000; ;) {
      const rows = await read(eastOwner, batch);
      if (rows.every(row => !['waiting', 'running'].includes(row.state))) return rows;
      assert.ok(Date.now() < deadline, JSON.stringify(rows));
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  };
  const requested = () => db.cluster.sql(`SELECT workspace_id FROM noticeos.hosted_job_occurrences
    WHERE lane='panel-refresh' AND occurrence LIKE 'manual/%'`);
  const token = await agentToken(origin, eastOwner, 'evidence:read');
  const newest = async table => {
    const { result } = await (await call({ authorization: `Bearer ${token}` }, '/api/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'query_panel', arguments: { workspace: east.workspaceId, asset, sql: `SELECT max(report_date)::text AS newest FROM ${table}` } } })).json();
    return result.isError ? null : result.structuredContent.rows[0][0];
  };

  assert.equal(await newest('bing_webmaster_ai_pages'), null);
  const batch = randomUUID();
  assert.equal(await drop('AIPageStatsReport', day(2), batch, true), 'imported');
  assert.equal(await drop('AISearchQueriesReport', day(2), batch, false), 'imported');
  assert.deepEqual(await ended(batch), [{ asset, state: 'finished' }]);
  assert.deepEqual([await newest('bing_webmaster_ai_pages'), await newest('bing_webmaster_ai_queries')], [day(2), day(2)]);
  assert.deepEqual(requested(), [{ workspace_id: east.workspaceId }], 'one rebuild for both files');
  // The batch belongs to its workspace, whoever asks from another one.
  assert.deepEqual([await read(eastInWest, batch), await read(westOwner, batch)], [null, null]);
  assert.equal((await call(westInEast, `${route}?batch=${batch}`)).status, 403);

  const again = randomUUID();
  assert.equal(await drop('AIPageStatsReport', day(2), again, true), 'unchanged');
  assert.equal(await drop('AISearchQueriesReport', day(2), again, false), 'unchanged');
  assert.equal(await read(eastOwner, again), null);
  assert.equal(requested().length, 1, 'files already imported rebuild nothing');

  // An archived report whose object is missing makes the rebuild fail.
  storeArchiveManifest(db, east.workspaceId, archives(east.workspaceId, 2, true).slice(1));
  const failing = randomUUID();
  assert.equal(await drop('AIPageStatsReport', day(1), failing, false), 'imported');
  assert.deepEqual(await ended(failing), [{ asset, state: 'failed' }]);
  assert.equal(await newest('bing_webmaster_ai_pages'), day(2), 'the last complete panel stays');
  const held = await (await call(eastOwner, route)).json();
  assert.equal(held.reports.find(row => row.report === 'ai-pages').newest, day(1), 'the imported file stays archived');
}

/** Erase history on the running server: the asset's files go from `east`, and
 * the same asset in `west` keeps every one of its own. */
export async function verifyCustomerErase({ origin, db, app, resources, eastOwner }) {
  const [east, west] = app.workspaces, { bucket } = resources;
  const folder = ({ workspaceId }, name) => path.join(db.customer, 'reports', workspaceId, name, asset);
  const stored = async ({ workspaceId }) => (await bucket.list({ prefix: `workspaces/${workspaceId}/` })).objects
    .map(object => object.key).filter(key => key.includes(`/${asset}/`)).sort();
  await prepareReportObjects(bucket, archives(west.workspaceId, 2));
  for (const name of ['downloads', 'history', 'reports', 'archive-cache']) {
    mkdirSync(folder(west, name), { recursive: true });
    writeFileSync(path.join(folder(west, name), 'kept.json'), '{}');
  }
  const kept = await stored(west);
  assert.equal(kept.length, 2);
  assert.ok((await stored(east)).length > 50);
  assert.ok(existsSync(folder(east, 'reports')));

  db.cluster.run(`UPDATE noticeos.assets SET status='retired' WHERE workspace_id=:'workspace'::uuid AND asset_id=:'asset';
    UPDATE noticeos.config_documents SET body=(body::jsonb #- ARRAY['assets',:'asset'])::json
      WHERE workspace_id=:'workspace'::uuid AND document_key='integrations';`, { vars: { workspace: east.workspaceId, asset } });
  const erased = await fetch(`${origin}/api/assets/${asset}/erase`, { method: 'POST', body: JSON.stringify({ confirm: asset }),
    headers: { origin, 'content-type': 'application/json', ...eastOwner }, signal: AbortSignal.timeout(30_000) });
  assert.equal(erased.status, 200, await erased.clone().text());

  const lines = [];
  const sweep = customerErasedFiles({ worker: resources.worker, bindings: () => resources.workspaces,
    deleteFolders: resources.reports.deleteFolders, log: line => lines.push(line) });
  sweep.tick();
  await sweep.whenIdle();
  assert.deepEqual(lines, []);
  assert.deepEqual(await stored(east), []);
  assert.deepEqual(await stored(west), kept);
  for (const name of ['downloads', 'history', 'reports', 'archive-cache']) {
    assert.equal(existsSync(folder(east, name)), false, name);
    assert.deepEqual(readdirSync(folder(west, name)), ['kept.json']);
  }
  assert.equal(existsSync(folder(east, 'reports') + '.reports'), false);
  const page = await (await fetch(`${origin}/api/assets/${asset}`, { headers: { origin, ...eastOwner }, signal: AbortSignal.timeout(30_000) })).json();
  assert.equal(page.asset.erasedFiles.state, 'deleting', 'finished only by a pass that began after the erase settled');
}
