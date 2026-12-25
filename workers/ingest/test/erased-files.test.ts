import { env } from 'cloudflare:test';
import { loadMeteredDataSpend } from '@noticeos/contract';
import { eraseRemovedAsset, readErasedFiles } from '@noticeos/contract/erased-history';
import { openWorkspaceStore, type WorkspaceStore } from '@noticeos/postgres';
import { recordMutation } from '@noticeos/postgres/mutation-audit';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { reserveDataForSeo, settleDataForSeo } from '../src/dataforseo-budget.js';
import { deleteErasedFiles, recordErasedFolders, type ErasedFilesAnswer } from '../src/erased-files.js';
import { asOwner, call, emptyTables, reset, storeArchiveRun, storedCount } from './helpers.js';

// Erase history deletes a removed product's rows at once. Its files follow in
// passes: each deletes what is left of that product and nothing else, and a
// pass that stopped half way is run again.

const ERASED = 'meadow.example', KEPT = 'northwind.example', NEIGHBOUR = 'meadow.example.org';
const MINUTE = 60_000;
let workspace: string;

beforeEach(async () => {
  await reset();
  workspace = await env.STORE.workspaceId();
  await asOwner(`DELETE FROM noticeos.config_documents WHERE document_key = 'integrations';
    INSERT INTO noticeos.config_documents (workspace_id, document_key, body, version, updated_at, updated_by)
    VALUES ('${workspace}', 'integrations', '{"assets":{"${KEPT}":{},"${NEIGHBOUR}":{}},"catalog":[]}', 1, now(), 'config:seed');
    INSERT INTO noticeos.assets (workspace_id, asset_id, domain, display_name, status, list_position)
    SELECT '${workspace}', id, id, id, 'live', 900 + n FROM unnest(ARRAY['${ERASED}','${KEPT}','${NEIGHBOUR}']) WITH ORDINALITY s(id, n)
    ON CONFLICT (workspace_id, asset_id) DO NOTHING;
    UPDATE noticeos.assets SET status = 'retired' WHERE asset_id = '${ERASED}';`);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await emptyTables(['workspace_mutation_audit', 'archive_runs', 'archive_objects', 'research_log', 'dataforseo_request_charges', 'integration_leases']);
  await asOwner(`DELETE FROM noticeos.config_documents WHERE document_key = 'integrations';
    DELETE FROM noticeos.assets WHERE asset_id IN ('${ERASED}','${KEPT}','${NEIGHBOUR}') AND list_position BETWEEN 901 AND 903;
    UPDATE noticeos.assets SET status = 'live' WHERE asset_id IN ('${ERASED}','${KEPT}');`);
});

/** What the Tower's Erase history does in its one transaction. */
async function erase(store: WorkspaceStore = env.STORE): Promise<number> {
  await store.write(async tx => {
    const erased = await eraseRemovedAsset(tx, ERASED);
    if (erased.outcome !== 'erased') throw new Error(erased.outcome);
    await recordMutation(tx, null, { event: 'asset.erase', assetId: ERASED, subject: { deletedCount: erased.deleted } });
  });
  return Date.now();
}

async function setStatus(status: string): Promise<void> {
  await env.STORE.write(async tx => {
    await tx.execute('UPDATE noticeos.assets SET status = $2 WHERE asset_id = $1', [ERASED, status]);
    await recordMutation(tx, null, { event: 'asset.column', assetId: ERASED, subject: { column: 'status' } });
  });
}

const put = (key: string, asset: string | null, workspaceId: string | null = workspace) =>
  env.RAW_SIGNALS.put(key, 'x', { customMetadata: { ...(asset ? { asset } : {}), ...(workspaceId ? { workspaceId } : {}) } });

let runs = 0;
async function run(asset: string, objectKey: string | null, at = '2026-09-02T12:15:00.000Z'): Promise<void> {
  await storeArchiveRun({
    id: crypto.randomUUID(), asset, integration: 'gsc', report: 'query', credential_ref: 'fixture', property_ref: `sc-domain:${asset}`,
    report_date: `2026-08-${String(1 + (runs++ % 28)).padStart(2, '0')}`, finished_at: at, status: objectKey ? 'success' : 'error', data_state: 'provider-final',
    provider_rows: objectKey ? 1 : 0, request_count: 1, provider_truncated: false,
    ...(objectKey ? { object_key: objectKey, content_sha256: 'a'.repeat(64), object_bytes: 1 } : { error_code: 'local_store_failed', error_message: 'late' }),
  });
}

async function keys(): Promise<string[]> {
  return (await env.RAW_SIGNALS.list()).objects.map(object => object.key).sort();
}

const report = (asset: string, file = 'a.json.gz', provider = 'google/gsc') => `workspaces/${workspace}/raw/${provider}/${asset}/query/2026-08-01/${file}`;
const state = async () => (await env.STORE.read(tx => readErasedFiles(tx, ERASED)))[0]!;
/** The host's side of a pass whose folders all went. */
const confirm = (answer: ErasedFilesAnswer, nowMs: number, deleted = true) =>
  recordErasedFolders(env, answer.folders.map(pass => ({ ...pass, deleted })), nowMs);

it('deletes every file of the erased product and leaves every other product and workspace as it was', async () => {
  const foreign = crypto.randomUUID();
  const going = [
    report(ERASED), report(ERASED, 'b.json.gz'), report(ERASED, 'c.json.gz', 'dataforseo/dataforseo'),
    `workspaces/${workspace}/checkpoints/dataforseo/${ERASED}/2026-08-01/ranked-keywords/${'c'.repeat(64)}.json`,
    `workspaces/${workspace}/checkpoints/dataforseo-refused/${ERASED}/2026-08-01/serp-panel.json`,
    `workspaces/${workspace}/checkpoints/dataforseo-queue/${ERASED}/2026-08-01/${'c'.repeat(64)}.json`,
    `raw/google/gsc/${ERASED}/query/2026-07-01/old.json.gz`, `signals/${ERASED}/older.json.gz`,
    `workspaces/${workspace}/raw/legacy/raw/google/gsc/${ERASED}/query/2026-07-01/old.json.gz`,
    `checkpoints/dataforseo/${ERASED}/2026-07-01/ranked-keywords/${'d'.repeat(64)}.json`,
  ];
  const staying = [
    report(KEPT), report(NEIGHBOUR), `workspaces/${workspace}/checkpoints/dataforseo/${KEPT}/2026-08-01/ranked-keywords/${'e'.repeat(64)}.json`,
    `workspaces/${workspace}/checkpoints/dataforseo-queue/${KEPT}/2026-08-01/${'e'.repeat(64)}.json`,
    `raw/google/gsc/${KEPT}/query/2026-07-01/old.json.gz`, `signals/${KEPT}/older.json.gz`,
    `workspaces/${workspace}/checkpoints/dataforseo-refused/${KEPT}/2026-08-01/serp-panel.json`,
    // Another workspace's files for a product of the same name.
    `workspaces/${foreign}/raw/google/gsc/${ERASED}/query/2026-08-01/a.json.gz`,
    `workspaces/${foreign}/checkpoints/dataforseo/${ERASED}/2026-08-01/ranked-keywords/${'f'.repeat(64)}.json`,
    // No product's report: a database export and a quota reading.
    `cloudflare-d1/${workspace}/${'1'.repeat(32)}/db/run.sql`, `workspaces/${workspace}/checkpoints/ga4-funnel-quota/${'2'.repeat(64)}.json`,
  ];
  for (const key of going) await put(key, ERASED, key.startsWith('workspaces/') ? workspace : null);
  for (const key of staying) await put(key, key.includes(`/${ERASED}/`) ? ERASED : KEPT, key.includes(foreign) ? foreign : null);
  // In the product's own folder, but another product's report still names one
  // file and two are labelled as somebody else's.
  const shared = report(ERASED, 'shared.json.gz'), labelled = report(ERASED, 'labelled.json.gz'), elsewhere = report(ERASED, 'elsewhere.json.gz');
  await put(shared, ERASED);
  await put(labelled, KEPT);
  await put(elsewhere, ERASED, foreign);
  for (const key of [...going.filter(key => /^(?:workspaces\/[^/]+\/raw\/(?!legacy)|raw\/|signals\/)/u.test(key)), shared]) await run(ERASED, key);
  await run(KEPT, shared);
  await run(KEPT, `raw/google/gsc/${KEPT}/query/2026-07-01/old.json.gz`);
  const everything = await keys();
  expect(everything).toHaveLength(going.length + staying.length + 3);

  // Nothing is deleted for a product that is only removed.
  expect(await deleteErasedFiles(env)).toEqual({ folders: [], unfinished: 0 });
  expect(await keys()).toEqual(everything);

  const at = await erase();
  const first = await deleteErasedFiles(env, at);
  expect(first).toEqual({ folders: [{ asset: ERASED, triedAt: new Date(at).toISOString() }], unfinished: 1 });
  expect(await keys()).toEqual([...staying, shared, labelled, elsewhere].sort());
  expect(await storedCount('SELECT count(*)::int AS n FROM noticeos.archive_runs WHERE asset_id = $1', [KEPT])).toBe(2);

  // The files are gone, but work that began before the erase may still write.
  expect(await confirm(first, at)).toEqual({ folders: [], unfinished: 1 });
  expect(await deleteErasedFiles(env, at + 11 * MINUTE)).toEqual({ folders: [], unfinished: 1 });
  await put(report(ERASED, 'late.json.gz'), ERASED);
  const last = await deleteErasedFiles(env, at + 31 * MINUTE);
  expect(last.folders).toHaveLength(1);
  expect(await keys()).toEqual([...staying, shared, labelled, elsewhere].sort());
  expect(await confirm(last, at + 31 * MINUTE)).toEqual({ folders: [], unfinished: 0 });
  expect(await state()).toMatchObject({ finished: true, progress: { left: null, finishedAt: new Date(at + 31 * MINUTE).toISOString() } });
  expect(await deleteErasedFiles(env, at + 120 * MINUTE)).toEqual({ folders: [], unfinished: 0 });
});

it('deletes an older file only when its label or the report inside names the erased product', async () => {
  // A product may be called what another one's files have in their path, and
  // these files lost the report record that would name their product.
  const key = (name: string) => `raw/google/gsc/${KEPT}/${ERASED}/2026-07-01/${name}.json.gz`;
  const inside = async (name: string, content: string) => env.RAW_SIGNALS.put(key(name),
    await new Response(new Blob([content]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
  await put(key('label-own'), ERASED, null);
  await put(key('label-other'), KEPT, null);
  await inside('inside-own', JSON.stringify({ asset: ERASED }));
  await inside('inside-other', JSON.stringify({ asset: KEPT }));
  await inside('inside-nothing', '{');
  await put(key('unreadable'), null, null);
  await asOwner(['label-own', 'label-other', 'inside-own', 'inside-other', 'inside-nothing', 'unreadable']
    .map(name => `INSERT INTO noticeos.archive_objects (workspace_id, object_key, content_sha256, object_bytes, first_stored_at)
    VALUES ('${workspace}', '${key(name)}', '${'b'.repeat(64)}', 1, now());`).join('\n'));
  await deleteErasedFiles(env, await erase());
  expect(await keys()).toEqual(['inside-nothing', 'inside-other', 'label-other', 'unreadable'].map(key));
});

it('runs a pass again when it stopped in the archive or the folders were never confirmed', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await put(report(ERASED), ERASED);
  await put(report(ERASED, 'c.json.gz', 'dataforseo/dataforseo'), ERASED);
  const at = await erase();
  expect(await state()).toMatchObject({ finished: false, progress: null });

  // The storage fails after the first provider's files went.
  const remove = env.RAW_SIGNALS.delete.bind(env.RAW_SIGNALS);
  let calls = 0;
  const failing = new Proxy(env.RAW_SIGNALS, { get(target, name) {
    if (name === 'delete') return async (names: string[]) => { if (++calls > 1) throw new Error('storage unavailable'); return remove(names); };
    const value: unknown = Reflect.get(target, name);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const now = at + 40 * MINUTE;
  const broken = await deleteErasedFiles({ ...env, RAW_SIGNALS: failing }, now);
  expect(await keys()).toHaveLength(1);
  // Deleting the folders does not make up for the archive.
  await confirm(broken, now);
  expect(await state()).toMatchObject({ finished: false, progress: { left: 'archive', finishedAt: null } });

  expect(await deleteErasedFiles(env, now + 9 * MINUTE)).toEqual({ folders: [], unfinished: 1 });
  const again = await deleteErasedFiles(env, now + 10 * MINUTE);
  expect(await keys()).toEqual([]);
  // The host stopped, or a folder could not be deleted: neither finishes it.
  expect(await state()).toMatchObject({ finished: false, progress: { left: 'folders' } });
  expect(await confirm(again, now + 10 * MINUTE, false)).toEqual({ folders: [], unfinished: 1 });

  const done = await deleteErasedFiles(env, now + 20 * MINUTE);
  expect(done.folders).toHaveLength(1);
  // An answer about the pass before this one is too old to finish it.
  expect((await confirm(again, now + 20 * MINUTE)).unfinished).toBe(1);
  expect((await confirm(done, now + 20 * MINUTE)).unfinished).toBe(0);
  expect((await state()).progress).toMatchObject({ tables: false });
});

it('remembers that archived tables of the whole workspace stay in a folder', async () => {
  const now = await erase() + 40 * MINUTE;
  const { folders } = await deleteErasedFiles(env, now);
  await recordErasedFolders(env, folders.map(pass => ({ ...pass, deleted: true, tables: true })), now);
  expect(await state()).toMatchObject({ finished: true, progress: { tables: true } });
});

it('deletes the row a paid request left when it was still running during the erase, and keeps its cost counted', async () => {
  const reserved = await reserveDataForSeo(env.STORE, {
    asset: ERASED, requestKey: 'a'.repeat(64), requestClock: () => Date.now(), reserveUsd: 3, capUsd: 25, fenceUnsettled: true });
  if (reserved.kind !== 'reserved') throw new Error(reserved.kind);
  const spent = async () => (await loadMeteredDataSpend(env.STORE, new Date())).spentUsd;
  const at = await erase();
  expect(await spent()).toBe(3);
  await confirm(await deleteErasedFiles(env, at), at);

  // The provider answers now. Its price has nowhere to go, so the collection
  // records a failed report for a product that has no history any more.
  await expect(settleDataForSeo(env.STORE, reserved.attemptId, 2, true)).rejects.toThrow();
  await run(ERASED, null, new Date().toISOString());
  const rows = () => storedCount('SELECT count(*)::int AS n FROM noticeos.archive_runs WHERE asset_id = $1', [ERASED]);
  expect(await rows()).toBe(1);
  await deleteErasedFiles(env, at + 10 * MINUTE);
  expect(await rows()).toBe(0);
  expect(await spent()).toBe(3);

  // A long collection reaches the product after its erase was finished.
  const settled = at + 40 * MINUTE;
  await confirm(await deleteErasedFiles(env, settled), settled);
  expect((await state()).finished).toBe(true);
  await run(ERASED, null, new Date().toISOString());
  expect(await state()).toMatchObject({ finished: false, late: true });
  const reopened = await deleteErasedFiles(env, settled + 10 * MINUTE);
  expect(await rows()).toBe(0);
  expect((await confirm(reopened, settled + 10 * MINUTE)).unfinished).toBe(0);
  expect(await storedCount("SELECT count(*)::int AS n FROM noticeos.workspace_mutation_audit WHERE event = 'asset.erase'")).toBe(1);
});

it('keeps what a restored product collects, and still deletes what is older than the erase', async () => {
  await put(report(ERASED), ERASED);
  await run(ERASED, report(ERASED));
  const at = await erase();
  await new Promise(resolve => setTimeout(resolve, 5));
  await setStatus('onboarding');
  const collected = report(ERASED, 'new.json.gz'), unrecorded = report(ERASED, 'storing.json.gz');
  await put(collected, ERASED);
  await run(ERASED, collected, new Date().toISOString());
  // Stored a moment before its row is written.
  await put(unrecorded, ERASED);

  // Its folders still hold what was erased, so they go once. The panels built
  // from what it collects now stay.
  const first = await deleteErasedFiles(env, at + MINUTE);
  expect(first).toMatchObject({ folders: [{ asset: ERASED }], unfinished: 1 });
  expect(await keys()).toEqual([collected, unrecorded].sort());
  expect(await storedCount('SELECT count(*)::int AS n FROM noticeos.archive_runs WHERE asset_id = $1', [ERASED])).toBe(1);
  await confirm(first, at + MINUTE);
  expect(await deleteErasedFiles(env, at + 31 * MINUTE)).toEqual({ folders: [], unfinished: 0 });
  expect((await state()).finished).toBe(true);

  // Removed once more, with its new history kept.
  await setStatus('retired');
  expect(await deleteErasedFiles(env, at + 60 * MINUTE)).toEqual({ folders: [], unfinished: 0 });
  expect(await storedCount('SELECT count(*)::int AS n FROM noticeos.archive_runs WHERE asset_id = $1', [ERASED])).toBe(1);
  expect(await keys()).toEqual([collected, unrecorded].sort());
});

it('keeps a file collected for a product that was restored while a pass was running', async () => {
  await put(report(ERASED), ERASED);
  const at = await erase();
  await new Promise(resolve => setTimeout(resolve, 5));
  // The product comes back after the pass was claimed, and its first new file
  // is stored before the row that names it.
  const collected = report(ERASED, 'storing.json.gz');
  let restored = false;
  const bucket = new Proxy(env.RAW_SIGNALS, { get(target, name) {
    if (name === 'list') return async (options: R2ListOptions) => {
      if (!restored) { restored = true; await setStatus('onboarding'); await put(collected, ERASED); }
      return target.list(options);
    };
    const value: unknown = Reflect.get(target, name);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  await deleteErasedFiles({ ...env, RAW_SIGNALS: bucket }, at + MINUTE);
  expect(restored).toBe(true);
  expect(await keys()).toEqual([collected]);
});

it('stops before the next group of files when the workspace is closed during a run', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await put(report(ERASED), ERASED);
  await put(report(ERASED, 'c.json.gz', 'dataforseo/dataforseo'), ERASED);
  const at = await erase();
  const remove = vi.spyOn(env.RAW_SIGNALS, 'delete');
  // Open for the claim and the first provider's files, then closed.
  let asked = 0;
  await expect(deleteErasedFiles(env, at, async () => { if (++asked > 2) throw new Error('closed'); })).rejects.toThrow('closed');
  expect(remove).toHaveBeenCalledTimes(1);
  expect(await keys()).toHaveLength(1);
  expect(await state()).toMatchObject({ finished: false, progress: { left: 'archive' } });
  // Opened again, a later run finishes the archive.
  expect((await deleteErasedFiles(env, at + 10 * MINUTE)).folders).toHaveLength(1);
  expect(await keys()).toEqual([]);
});

it('leaves the folders of a product that came back long before the first pass', async () => {
  await put(report(ERASED), ERASED);
  const at = await erase();
  await new Promise(resolve => setTimeout(resolve, 5));
  await setStatus('live');
  expect(await deleteErasedFiles(env, at + 25 * 60 * MINUTE)).toEqual({ folders: [], unfinished: 0 });
  expect(await keys()).toEqual([]);
});

it('gives each pass to one runner', async () => {
  const at = await erase();
  const answers = await Promise.all([deleteErasedFiles(env, at), deleteErasedFiles(env, at)]);
  expect(answers.flatMap(answer => answer.folders)).toHaveLength(1);
});

it('reads one workspace only', async () => {
  const at = await erase(), other = crypto.randomUUID();
  await asOwner(`INSERT INTO noticeos.workspaces (workspace_id, slug, display_name) VALUES ('${other}', 'erased-${other}', 'Other');`);
  const store = openWorkspaceStore(env.POSTGRES.connectionString, { workspaceId: other });
  await put(report(ERASED), ERASED);
  try {
    expect(await deleteErasedFiles({ ...env, NOTICEOS_WORKSPACE_PROFILE: 'hosted', STORE: store }, at)).toEqual({ folders: [], unfinished: 0 });
    expect(await keys()).toEqual([report(ERASED)]);
  } finally {
    await store.close();
    await asOwner(`DELETE FROM noticeos.workspace_counters WHERE workspace_id = '${other}'; DELETE FROM noticeos.workspaces WHERE workspace_id = '${other}';`);
  }
});

it('answers only the runner on this computer', async () => {
  const ask = (body: unknown, headers: Record<string, string> = {}) => call(new Request('https://ingest.local/api/erased-files', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${env.OPERATOR_TOKEN}`, ...headers }, body: JSON.stringify(body) }));
  await put(report(ERASED), ERASED);
  await erase();
  expect((await ask({}, { authorization: 'Bearer nope' })).status).toBe(401);
  expect((await ask({}, { origin: 'https://ingest.local' })).status).toBe(403);
  for (const body of [[], { asset: ERASED }, { folders: 'all' }, { folders: [{ asset: ERASED }] },
    { folders: [{ asset: ERASED, triedAt: '2026-09-01T00:00:00.000Z', deleted: true, tables: 'yes' }] }]) expect((await ask(body)).status).toBe(400);
  expect(await keys()).toHaveLength(1);
  const answer = await ask({});
  expect(answer.status).toBe(200);
  expect(await answer.json()).toMatchObject({ folders: [{ asset: ERASED }], unfinished: 1 });
  expect(await keys()).toEqual([]);
});
