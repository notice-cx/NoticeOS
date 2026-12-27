// @vitest-environment node
import { afterEach, expect, it } from "vitest";
import type { WorkspaceStore } from "@noticeos/postgres";
import type { ProductDelegation } from "@noticeos/contract/delegation";
import { checkDelegation, loadDelegation, narrowForIncident, writeDelegation } from "../worker/delegation";
import { createTestStore, createTwoWorkspaceStores, postgresUnavailable, releaseTestStores } from "./postgres-store";

const run = it.skipIf(postgresUnavailable() !== null);
const asset = { id: "meadow.example", createdAt: "2026-01-02T03:04:05.000Z" };
const owner = "owner-person";

afterEach(releaseTestStores);

const add = (store: WorkspaceStore) => store.write(tx => tx.execute(
  `INSERT INTO noticeos.assets (workspace_id, asset_id, display_name, status, sense_only, created_at)
     VALUES ($1, $2, 'Meadow', 'live', false, $3)`, [tx.workspaceId, asset.id, asset.createdAt]));
const update = (store: WorkspaceStore, sql: string) => store.write(tx => tx.execute(
  `UPDATE noticeos.assets SET ${sql} WHERE workspace_id = $1 AND asset_id = $2`, [tx.workspaceId, asset.id]));
const send = (store: WorkspaceStore, body: Record<string, unknown>) => writeDelegation(
  new Request("https://tower.example.test", { method: "POST", body: JSON.stringify({ createdAt: asset.createdAt, ...body }) }), store, asset.id, owner);
async function choose(store: WorkspaceStore, body: Record<string, unknown>): Promise<ProductDelegation> {
  const response = await send(store, body);
  expect(response.status).toBe(200);
  return await response.json() as ProductDelegation;
}
const check = (store: WorkspaceStore, kind: string, startedAt: number | null = null, identity = asset) => store.write(tx =>
  checkDelegation(tx, identity, { kind, step: "prepare", touches: [], startedAt, approved: false }));

run("keeps an owner's choice per kind of change, in one workspace, with a record of each change", async () => {
  const { first, second } = await createTwoWorkspaceStores();
  await add(first);
  await add(second);
  expect(await loadDelegation(first, asset)).toEqual({ version: 0, saved: null, monitorOnly: false, history: [], mayPublish: false });
  await choose(first, { expect: 0, kind: "copy", level: "prepare", days: 30 });
  const saved = await choose(first, { expect: 1, kind: "feature", level: "observe" });
  expect(saved).toEqual(await loadDelegation(first, asset));
  expect(saved.history.map(entry => entry.text)).toEqual(["An owner chose Observe for Feature", "An owner chose Prepare for Copy, for 30 days"]);
  expect(saved.saved!.choices.copy!.until! - Date.now()).toBeLessThanOrEqual(30 * 86_400_000);
  expect(await check(first, "copy", 2)).toMatchObject({ allowed: true });
  expect(await check(first, "feature", 2)).toMatchObject({ allowed: false, reason: "outside-choice" });
  expect(await check(second, "copy")).toMatchObject({ allowed: false, reason: "not-chosen" });
  expect((await loadDelegation(second, asset))!.version).toBe(0);
});

run("refuses an unknown, open-ended, stale or misdirected choice and keeps the current one", async () => {
  const { call } = await createTestStore();
  await add(call);
  const saved = await choose(call, { expect: 0, kind: "copy", level: "observe" });
  for (const body of [
    { kind: "pricing", level: "prepare", days: 30 }, { kind: "copy", level: "publish", days: 30 }, { kind: "copy", level: "prepare" },
    { kind: "copy", level: "maintain", days: 3650 }, { kind: "copy", level: "observe", days: 30 }, { kind: "copy", level: "prepare", days: 30, expect: "1" },
    { kind: "copy", level: "prepare", days: 30, createdAt: 5 },
  ]) expect((await send(call, { expect: 1, ...body })).status).toBe(422);
  expect((await send(call, { expect: 0, kind: "copy", level: "prepare", days: 30 })).status).toBe(409);
  expect((await send(call, { expect: 1, kind: "copy", level: "prepare", days: 30, createdAt: "2025-01-01T00:00:00.000Z" })).status).toBe(404);
  expect(await loadDelegation(call, asset)).toEqual(saved);
  await update(call, "status = 'retired'");
  expect((await send(call, { expect: 1, kind: "copy", level: "prepare", days: 30 })).status).toBe(404);
});

run("an incident narrows at once, without a version, and stops work and saves begun before it", async () => {
  const { call } = await createTestStore();
  await add(call);
  await choose(call, { expect: 0, kind: "copy", level: "prepare", days: 30 });
  await choose(call, { expect: 1, kind: "template", level: "prepare", days: 30 });
  const narrow = (kinds: "all" | string[]) => call.write(tx => narrowForIncident(tx, asset.id, { kinds, at: Date.now(), reason: "Checkout failed" }, "operator-person"));
  expect(await narrow(["copy"])).toBe(true);
  expect(await check(call, "copy", 2)).toMatchObject({ allowed: false, reason: "incident" });
  expect(await check(call, "template", 2)).toMatchObject({ allowed: true });
  expect((await send(call, { expect: 2, kind: "copy", level: "prepare", days: 30 })).status).toBe(409);
  const again = await choose(call, { expect: 3, kind: "copy", level: "prepare", days: 30 });
  expect(again.history.map(entry => entry.text)[1]).toBe("An incident limited Copy to Observe");
  expect(await check(call, "copy", 2)).toMatchObject({ allowed: false, reason: "stale-work" });
  expect(await check(call, "copy", 4)).toMatchObject({ allowed: true });
  // An archived product keeps the limit for the day it returns.
  await update(call, "status = 'retired'");
  expect(await check(call, "copy", 4)).toMatchObject({ allowed: false, reason: "not-chosen" });
  expect(await narrow("all")).toBe(true);
  await update(call, "status = 'live'");
  expect(await check(call, "template")).toMatchObject({ allowed: false, reason: "incident" });
  expect(await call.write(tx => narrowForIncident(tx, "missing.example", { kinds: "all", at: 1, reason: "" }, owner))).toBe(false);
});

run("Monitor only, a re-created product, a damaged document and a restored copy all answer Observe", async () => {
  const { call } = await createTestStore();
  await add(call);
  await choose(call, { expect: 0, kind: "copy", level: "maintain", days: 90 });
  await update(call, "sense_only = true");
  expect(await check(call, "copy")).toMatchObject({ allowed: false, reason: "monitor-only" });
  await update(call, "sense_only = false");
  expect(await check(call, "copy", null, { ...asset, createdAt: "2026-05-05T00:00:00.000Z" })).toMatchObject({ allowed: false, reason: "not-chosen" });
  expect(await loadDelegation(call, { ...asset, createdAt: "2026-05-05T00:00:00.000Z" })).toBeNull();
  const rewrite = (sql: string) => call.write(tx => tx.execute(
    `UPDATE noticeos.config_documents SET ${sql} WHERE workspace_id = $1 AND document_key LIKE 'delegation-%'`, [tx.workspaceId]));
  // What restoring a backup does: the earlier body under a later version.
  await rewrite("version = 9");
  expect(await check(call, "copy")).toMatchObject({ allowed: false, reason: "unreadable" });
  expect(await loadDelegation(call, asset)).toMatchObject({ version: 9, saved: null });
  await choose(call, { expect: 9, kind: "template", level: "prepare", days: 30 });
  expect(await check(call, "copy")).toMatchObject({ allowed: false, reason: "not-chosen" });
  await rewrite(`body = '[]'`);
  expect(await check(call, "template")).toMatchObject({ allowed: false, reason: "unreadable" });
});
