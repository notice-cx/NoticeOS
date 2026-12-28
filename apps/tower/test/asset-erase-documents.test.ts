// @vitest-environment node
import { afterEach, expect, it } from "vitest";
import type { WorkspaceStore } from "@noticeos/postgres";
import { handleAssetEraseRequest } from "../worker/asset-erase-route";
import { loadDelegation, writeDelegation } from "../worker/delegation";
import { loadFirstChecks } from "../worker/first-check";
import { loadWorkspaceGoal, writeWorkspaceGoal } from "../worker/product-goal";
import { loadReleaseRecovery, writeReleaseRecovery } from "../worker/release-recovery";
import { loadSourceMatches, writeSourceMatch } from "../worker/source-match";
import { assetDocumentKey } from "../worker/workspace-document";
import { createTestStore, postgresUnavailable, releaseTestStores } from "./postgres-store";

// A product that is removed and then restored keeps its creation time, so what
// people decided about it would come back with it unless an erase clears it.

const run = it.skipIf(postgresUnavailable() !== null);
const PERSON = "00000000-0000-4000-8000-000000000003";
// Microseconds, as the database stores a creation time of its own.
const erased = { id: "meadow.example", at: "2026-01-02T03:04:05.678912Z", createdAt: "2026-01-02T03:04:05.678Z" };
const kept = { id: "northwind.example", at: "2026-01-02T03:04:05.678912Z", createdAt: "2026-01-02T03:04:05.678Z" };
type Product = typeof erased;

afterEach(releaseTestStores);

const status = (store: WorkspaceStore, product: Product, to: string) => store.write(tx => tx.execute(
  "UPDATE noticeos.assets SET status = $3 WHERE workspace_id = $1 AND asset_id = $2", [tx.workspaceId, product.id, to]));
const post = (product: Product, body: Record<string, unknown>) =>
  new Request("https://tower.example.test", { method: "POST", body: JSON.stringify({ createdAt: product.createdAt, expect: 0, ...body }) });
const saveGoal = (store: WorkspaceStore, product: Product, body: Record<string, unknown> = { goal: "Private: win back Alder & Co." }) =>
  writeWorkspaceGoal(post(product, body), store, product.id, PERSON);

async function decide(store: WorkspaceStore, product: Product) {
  await store.write(tx => tx.execute(`INSERT INTO noticeos.annotations (workspace_id, asset_id, at, kind, note, created_at)
    VALUES ($1::uuid, $2, now(), 'deploy', 'New checkout', now())`, [tx.workspaceId, product.id]));
  const { latest } = await loadReleaseRecovery(store, product, Date.now());
  const step = { type: "check", releaseWorks: false, previousWorks: true, ownerOnly: false, named: { release: "v2", previous: "v1" } };
  const replies = [
    await saveGoal(store, product),
    await writeSourceMatch(post(product, { source: "gsc", ref: "sc-domain:example.com", match: false }), store, product.id, PERSON),
    await writeDelegation(post(product, { kind: "copy", level: "prepare", days: 30 }), store, product.id, PERSON),
    await writeReleaseRecovery(post(product, { release: latest!.id, step, subject: { action: "Complete a booking", kind: "copy" } }), store, product.id, { id: PERSON, owner: true }),
  ];
  expect(replies.map(reply => reply.status)).toEqual([200, 200, 200, 200]);
  await store.write(async tx => tx.execute(`INSERT INTO noticeos.config_documents (workspace_id, document_key, body, version, updated_at, updated_by)
    VALUES ($1::uuid, $2, $3::json, 1, now(), $4)`, [tx.workspaceId, await assetDocumentKey("first-check", product), JSON.stringify({ checks: [{
    id: PERSON, goal: "Private: win back Alder & Co.", goalVersion: 1, check: "Call Alder & Co.", evidence: "One lost account.", subject: null, source: null,
    approvedAt: 1, approvedBy: PERSON, sent: null, refused: null, taskId: null }] }), PERSON]));
}
async function decided(store: WorkspaceStore, product: Product) {
  const delegation = (await loadDelegation(store, product))!;
  return { goal: (await loadWorkspaceGoal(store, product, Date.now()))?.goal ?? null, sources: (await loadSourceMatches(store, product))!.decisions.length,
    delegated: Object.keys(delegation.saved!.choices), history: delegation.history.length, recovery: (await loadReleaseRecovery(store, product, Date.now())).items.length,
    checks: (await loadFirstChecks(store, product, Date.now())).checks.length };
}
const nothing = { goal: null, sources: 0, delegated: [], history: 0, recovery: 0, checks: 0 };
const everything = { goal: "Private: win back Alder & Co.", sources: 1, delegated: ["copy"], history: 1, recovery: 1, checks: 1 };

run("clears what people decided about an erased product, so a restored one starts without it", async () => {
  const { call } = await createTestStore();
  for (const product of [erased, kept]) {
    await call.write(tx => tx.execute(`INSERT INTO noticeos.assets (workspace_id, asset_id, display_name, status, sense_only, created_at)
      VALUES ($1, $2, 'Product', 'live', false, $3)`, [tx.workspaceId, product.id, product.at]));
    await decide(call, product);
    expect(await decided(call, product)).toEqual(everything);
  }
  await call.write(tx => tx.execute(`INSERT INTO noticeos.config_documents (workspace_id, document_key, body, version, updated_at, updated_by)
    VALUES ($1::uuid, 'integrations', $2, 1, now(), 'config:seed')`, [tx.workspaceId, JSON.stringify({ assets: { [kept.id]: {} }, catalog: [] })]));
  const url = new URL(`https://tower.example.test/api/assets/${erased.id}/erase`);
  const erase = () => handleAssetEraseRequest(new Request(url, { method: "POST", headers: { "content-type": "application/json", origin: url.origin },
    body: JSON.stringify({ confirm: erased.id }) }), url, call, erased.id);

  // An archived product keeps its decisions, and a refused erase clears none.
  expect((await erase()).status).toBe(409);
  expect(await decided(call, erased)).toEqual(everything);

  await status(call, erased, "retired");
  expect((await erase()).status).toBe(200);
  const stored = () => call.read(tx => tx.query<{ body: string }>("SELECT body::text AS body FROM noticeos.config_documents WHERE workspace_id = $1::uuid", [tx.workspaceId]));
  expect((await stored()).filter(row => /Alder/u.test(row.body))).toHaveLength(2); // the other product's goal and check
  expect((await stored()).filter(row => row.body === "{}")).toHaveLength(5);

  await status(call, erased, "live");
  expect(await decided(call, erased)).toEqual(nothing);
  expect(await decided(call, kept)).toEqual(everything);

  // It takes new decisions as a new product does.
  const goal = async (body: Record<string, unknown>) => { const reply = await saveGoal(call, erased, body); return { status: reply.status, body: await reply.json() as { version: number } }; };
  const old = { goal: "From a page opened before the erase", expect: 1 };
  expect((await goal(old)).status).toBe(409);
  const saved = await goal({ goal: "Sell more trips" });
  expect(saved.status).toBe(200);
  expect(await loadWorkspaceGoal(call, erased, Date.now())).toMatchObject({ goal: "Sell more trips", version: saved.body.version, history: [] });
  expect((await goal({ goal: "Sell more long trips", expect: saved.body.version })).status).toBe(200);
  const delegate = (expect: number) => writeDelegation(post(erased, { kind: "feature", level: "prepare", days: 30, expect }), call, erased.id, PERSON);
  expect((await delegate((await loadDelegation(call, erased))!.version)).status).toBe(200);
  expect(await decided(call, erased)).toEqual({ ...nothing, goal: "Sell more long trips", delegated: ["feature"], history: 1 });
  expect((await loadDelegation(call, erased))!.saved).not.toBeNull();

  // A page from before the erase cannot save over any of them, whatever version it saw.
  for (const seen of [0, 1]) expect([(await goal({ ...old, expect: seen })).status, (await delegate(seen)).status]).toEqual([409, 409]);
  expect(await loadWorkspaceGoal(call, erased, Date.now())).toMatchObject({ goal: "Sell more long trips" });
});
