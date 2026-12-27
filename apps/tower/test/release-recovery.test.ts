// @vitest-environment node
import { changeSuspended, type RecoveryStep } from "@noticeos/contract/release-recovery";
import { beforeEach, expect, it } from "vitest";
import type { RecoveryWrite, ReleaseRecoveryView } from "@shared/release-recovery";
import { handleReleaseRecoveryRequest, loadReleaseRecovery } from "../worker/release-recovery";
import { storeChange, storeWatchWindow } from "./change-rows";
import { createTestStore, type TestStore } from "./postgres-store";
import { addSites } from "./sites";

const ASSET = { id: "meadow.example", createdAt: "2026-01-02T09:00:00.000Z" };
const URL_ORIGIN = new URL(`https://tower.local/api/assets/${ASSET.id}/recovery`);
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const check = (releaseWorks: boolean, previousWorks: boolean | null = true): RecoveryStep =>
  ({ type: "check", releaseWorks, previousWorks, ownerOnly: false, named: { release: null, previous: null } });
const subject = { action: "Open Directions", kind: "template" as const };

let testDb: TestStore;
let first: number, second: number;

beforeEach(async () => {
  testDb = await createTestStore();
  await addSites(testDb, [{ id: ASSET.id, domain: null, displayName: "Meadow Board", status: "live", senseOnly: 0, createdAt: ASSET.createdAt }]);
  first = await deploy(40, "1111111");
  second = await deploy(30, "2222222");
});

const deploy = (days: number, ref: string | null) => storeChange(testDb.call, { asset: ASSET.id, at: ago(days), kind: "deploy", ref, note: "Release" });
const outcome = (id: string, release: number, result: string, days = 1) => storeWatchWindow(testDb.call, { id, asset: ASSET.id, refKind: "annotation", ref: String(release),
  registeredAt: ago(29), baselineStart: ago(58).slice(0, 10), baselineEnd: ago(31).slice(0, 10), offsets: [28], closed: { outcome: result, at: ago(days) } });
const load = async () => loadReleaseRecovery(testDb.call, ASSET, Date.now());
const request = (body: unknown, headers: Record<string, string> = { "content-type": "application/json", "sec-fetch-site": "same-origin" }, method = "POST") =>
  new Request(URL_ORIGIN, { method, headers, ...(method === "POST" ? { body: JSON.stringify(body) } : {}) });
const post = async (body: unknown, ...init: [Record<string, string>?, string?]) =>
  handleReleaseRecoveryRequest(request(body, ...init), URL_ORIGIN, testDb.call, ASSET.id, "operator");
const save = async (change: Omit<RecoveryWrite, "createdAt">) => {
  const response = await post({ createdAt: ASSET.createdAt, ...change });
  expect(response.status, await response.clone().text()).toBe(200);
  return await response.json() as ReleaseRecoveryView;
};
const states = (view: ReleaseRecoveryView) => view.items.map(({ release, status }) => [release.id, status.state, status.ask]);

it("asks nothing after a result that only missed its prediction", async () => {
  await outcome("missed", second, "inconclusive");
  expect(await load()).toMatchObject({ version: 0, latest: { id: second }, previous: { id: first }, items: [], suspension: { known: true, kinds: [] } });
});

it("turns an agreed decline into one question, and never into an undo by itself", async () => {
  await outcome("fell", second, "kill_confirmed");
  const asked = await load();
  expect(states(asked)).toEqual([[second, "ask", "check"]]);
  expect(asked.items[0]?.status.undo).toBeNull();
  const checked = await save({ expect: 0, release: second, subject, step: check(true) });
  expect(states(checked)).toEqual([[second, "ask", "approve"]]);
  expect(checked.items[0]?.status.undo).toMatchObject({ reverses: "2222222", restores: "1111111", allowed: null });
  const left = await save({ expect: 1, release: second, step: { type: "answer", allow: false } });
  expect(states(left)).toEqual([[second, "kept", null]]);
});

it("stops asking about an old decline, and asks about the live release after a newer one", async () => {
  await outcome("old", second, "kill_confirmed", 40);
  expect((await load()).items).toEqual([]);
  await outcome("recent", second, "kill_confirmed");
  const third = await deploy(0.5, "3333333");
  expect(states(await load())).toEqual([[second, "ask", "newer"]]);
  expect(states(await save({ expect: 0, release: third, subject, step: check(true) }))).toEqual([[third, "working", null]]);
});

it("reads the undo's own deploy as the undo, and never restores a release that was undone", async () => {
  await save({ expect: 0, release: second, subject, step: check(false) });
  await save({ expect: 1, release: second, step: check(false) });
  await save({ expect: 2, release: second, step: { type: "answer", allow: true } });
  const back = await deploy(0.1, "1111111");
  expect(states(await load())).toEqual([[second, "ready", null]]);
  const restored = await save({ expect: 3, release: second, step: { type: "result", previousRuns: true, works: true, numbers: null } });
  expect(states(restored)).toEqual([[second, "restored", "verify"]]);
  expect(changeSuspended(restored.suspension, "template")).toBe(false);
  await deploy(0.05, "4444444");
  expect((await load()).previous?.id).toBe(back);
});

it("holds the approval when another release arrives first", async () => {
  await save({ expect: 0, release: second, subject, step: check(false) });
  await save({ expect: 1, release: second, step: check(false) });
  await save({ expect: 2, release: second, step: { type: "answer", allow: true } });
  await deploy(0.1, "3333333");
  expect(states(await load())).toEqual([[second, "ask", "newer"]]);
});

it("holds every change while the saved record cannot be read", async () => {
  await save({ expect: 0, release: second, subject, step: check(false) });
  await testDb.call.write(tx => tx.execute("UPDATE noticeos.config_documents SET body = '{\"cases\":[{}]}'::json WHERE document_key LIKE 'release-recovery-%'"));
  const view = await load();
  expect(view.suspension).toEqual({ known: false });
  expect(changeSuspended(view.suspension, "copy")).toBe(true);
  const refused = await post({ createdAt: ASSET.createdAt, expect: 1, release: second, step: check(false) });
  expect([refused.status, await refused.json()]).toEqual([409, { error: "recovery_unreadable" }]);
});

it("refuses a request it cannot trust or read", async () => {
  const change = { createdAt: ASSET.createdAt, expect: 0, release: second, subject, step: check(false) };
  expect((await post(change, undefined, "GET")).status).toBe(405);
  expect((await post(change, { "content-type": "application/json", "sec-fetch-site": "cross-site" })).status).toBe(403);
  expect((await post(change, { "content-type": "text/plain", "sec-fetch-site": "same-origin" })).status).toBe(415);
  expect((await post({ ...change, canPublish: true })).status).toBe(422);
  expect((await post([])).status).toBe(422);
  expect((await load()).version).toBe(0);
});
