import { env } from 'cloudflare:test';
import { eraseRemovedAsset } from '@noticeos/contract/erased-history';
import { recordMutation } from '@noticeos/postgres/mutation-audit';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { deleteErasedFiles } from '../src/erased-files.js';
import { LegacyArchiveRefusal, legacyArchivePlan, prepareLegacyArchives } from '../src/legacy-archive.js';
import { sha256Hex } from '../src/shared.js';
import { signalObjectScope } from '../src/signal-objects.js';
import { asOwner, emptyTables, reset, storeArchiveRun } from './helpers.js';

// Before a standalone installation's workspace moves, its oldest report files
// are copied into the workspace's own folder. The list of files keeps the
// names of an erased product's files, whose reports and bytes are gone.

const ERASED = 'meadow.example', KEPT = 'northwind.example';
let workspace: string;

beforeEach(async () => {
  await reset();
  workspace = await env.STORE.workspaceId();
  await asOwner(`DELETE FROM noticeos.config_documents WHERE document_key = 'integrations';
    INSERT INTO noticeos.config_documents (workspace_id, document_key, body, version, updated_at, updated_by)
    VALUES ('${workspace}', 'integrations', '{"assets":{"${KEPT}":{}},"catalog":[]}', 1, now(), 'config:seed');
    INSERT INTO noticeos.assets (workspace_id, asset_id, domain, display_name, status, list_position)
    SELECT '${workspace}', id, id, id, 'live', 900 + n FROM unnest(ARRAY['${ERASED}','${KEPT}']) WITH ORDINALITY s(id, n)
    ON CONFLICT (workspace_id, asset_id) DO NOTHING;
    UPDATE noticeos.assets SET status = 'retired' WHERE asset_id = '${ERASED}';`);
});
afterEach(async () => {
  await emptyTables(['workspace_mutation_audit', 'archive_runs', 'archive_objects', 'research_log', 'dataforseo_request_charges', 'integration_leases']);
  await asOwner(`DELETE FROM noticeos.config_documents WHERE document_key = 'integrations';
    DELETE FROM noticeos.assets WHERE asset_id IN ('${ERASED}','${KEPT}') AND list_position BETWEEN 901 AND 902;
    UPDATE noticeos.assets SET status = 'live' WHERE asset_id IN ('${ERASED}','${KEPT}');`);
});

/** One saved report under a name without a workspace, with its record unless
 * `recorded` is false. */
async function store(asset: string, day: number, prefix = 'raw/google/gsc', recorded = true): Promise<string> {
  const date = `2026-06-${String(day).padStart(2, '0')}`;
  const canonical = { schemaVersion: 1, provider: 'google', integration: 'gsc', report: 'query', asset, credentialRef: 'fixture',
    propertyRef: 'fixture', reportDate: date, dataState: 'provider-final', providerRows: 1, providerTruncated: false,
    pages: [{ request: { dimensions: ['query'] }, response: { rows: [{ keys: [`search ${day}`], clicks: day }] } }] };
  const hash = await sha256Hex(JSON.stringify(canonical));
  const bytes = await new Response(new Blob([JSON.stringify(canonical)]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
  const key = `${prefix}/${asset}/query/${date}/${hash}.json.gz`;
  // Every saved file has its product in its label.
  await env.RAW_SIGNALS.put(key, bytes, { customMetadata: { asset } });
  if (!recorded) {
    await env.STORE.write(tx => tx.execute(
      `INSERT INTO noticeos.archive_objects (workspace_id, object_key, content_sha256, object_bytes, first_stored_at)
       VALUES ($1::uuid, $2, $3, $4, now())`, [tx.workspaceId, key, hash, bytes.byteLength]));
    return key;
  }
  await storeArchiveRun({ id: crypto.randomUUID(), asset, integration: 'gsc', report: 'query', credential_ref: 'fixture', property_ref: 'fixture',
    report_date: date, finished_at: `${date}T01:00:00.000Z`, status: 'success', data_state: 'provider-final', provider_rows: 1, request_count: 1,
    provider_truncated: false, object_key: key, content_sha256: hash, object_bytes: bytes.byteLength });
  return key;
}

async function erase(): Promise<void> {
  await env.STORE.write(async tx => {
    const erased = await eraseRemovedAsset(tx, ERASED);
    if (erased.outcome !== 'erased') throw new Error(erased.outcome);
    await recordMutation(tx, null, { event: 'asset.erase', assetId: ERASED, subject: { deletedCount: erased.deleted } });
  });
}

const copy = (key: string) => `workspaces/${workspace}/raw/legacy/${key}`;
const copies = async () => (await env.RAW_SIGNALS.list({ prefix: copy('') })).objects.map(object => object.key).sort();
const scope = () => signalObjectScope(env);

/** What the move's command does: read the plan, then ask for page after page. */
async function prepare() {
  const owner = await scope(), { through, objects, bytes } = await legacyArchivePlan(env, owner);
  for (let page = 0; page < 20; page++) {
    const progress = await prepareLegacyArchives(env, owner, { through, objects, bytes });
    if (progress.complete) return progress;
  }
  throw new Error('The preparation did not finish.');
}

it('skips the files of an erased product and copies every other one', async () => {
  // More than one page of the erased product's files, between the others.
  const kept = [await store(KEPT, 1)];
  for (let day = 1; day <= 6; day++) await store(ERASED, day, day % 2 ? 'raw/google/gsc' : 'signals');
  kept.push(await store(KEPT, 2, 'signals'), await store(KEPT, 3));
  await erase();
  const plan = await legacyArchivePlan(env, await scope());
  expect(plan).toMatchObject({ objects: 9, complete: false });
  await deleteErasedFiles(env);
  expect((await env.RAW_SIGNALS.list()).objects).toHaveLength(3);

  expect(await prepare()).toMatchObject({ complete: true, objects: 9, verified: 9, skipped: 6, bytes: plan.bytes, copiedBytes: plan.bytes });
  expect(await copies()).toEqual(kept.map(copy).sort());
  for (const key of kept) {
    const [from, to] = await Promise.all([env.RAW_SIGNALS.get(key), env.RAW_SIGNALS.get(copy(key))]);
    expect(new Uint8Array(await to!.arrayBuffer())).toEqual(new Uint8Array(await from!.arrayBuffer()));
  }
  expect(await legacyArchivePlan(env, await scope())).toMatchObject({ complete: true, verified: 9, skipped: 6 });
});

it('goes on after a product is erased while its files are being prepared', async () => {
  for (let day = 1; day <= 6; day++) await store(ERASED, day);
  const kept = await store(KEPT, 1);
  const owner = await scope(), { through, objects, bytes } = await legacyArchivePlan(env, owner);
  expect(await prepareLegacyArchives(env, owner, { through, objects, bytes })).toMatchObject({ verified: 4, complete: false });
  await erase();
  await deleteErasedFiles(env);
  expect(await prepare()).toMatchObject({ complete: true, verified: 7, skipped: 2 });
  expect(await copies()).toEqual([copy(kept)]);
});

it('still stops at a listed file without a report record when its product was not erased', async () => {
  await store(ERASED, 1);
  await erase();
  const orphan = await store(KEPT, 1, 'raw/google/gsc', false);
  await expect(prepare()).rejects.toThrow(LegacyArchiveRefusal);
  expect(await copies()).toEqual([]);
  expect(await env.RAW_SIGNALS.head(orphan)).not.toBeNull();
  expect(await legacyArchivePlan(env, await scope())).toMatchObject({ complete: false, verified: 0 });
});
