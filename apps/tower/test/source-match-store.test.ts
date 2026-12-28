// @vitest-environment node
import { afterEach, expect, it } from "vitest";
import { loadSourceMatches, writeSourceMatch } from "../worker/source-match";
import { assetDocumentKey } from "../worker/workspace-document";
import { createTestStore, postgresUnavailable, releaseTestStores } from "./postgres-store";

afterEach(releaseTestStores);

it.skipIf(postgresUnavailable() !== null)("reads past an answer about a source that only a later release knows, and keeps it", async () => {
  const { call } = await createTestStore();
  const asset = { id: "meadow.example", createdAt: "2026-01-02T03:04:05.000Z" }, key = await assetDocumentKey("source-match", asset);
  const answer = (source: string) => ({ source, ref: "example.com", match: false, at: 1 });
  const store = (decisions: unknown) => call.write(tx => tx.execute(`INSERT INTO noticeos.config_documents AS d (workspace_id, document_key, body, version, updated_at)
    VALUES ($1::uuid, $2, $3::json, 1, now()) ON CONFLICT (workspace_id, document_key) DO UPDATE SET body = excluded.body`, [tx.workspaceId, key, JSON.stringify({ decisions })]));
  await call.write(tx => tx.execute(`INSERT INTO noticeos.assets (workspace_id, asset_id, display_name, status, sense_only, created_at)
    VALUES ($1, $2, 'Meadow', 'live', false, $3)`, [tx.workspaceId, asset.id, asset.createdAt]));
  await store([answer("gsc"), answer("orbital-relay")]);
  expect(await loadSourceMatches(call, asset)).toEqual({ version: 1, decisions: [answer("gsc")] });

  const reply = await writeSourceMatch(new Request("https://tower.example.test", { method: "POST",
    body: JSON.stringify({ createdAt: asset.createdAt, expect: 1, source: "gsc", ref: "example.com", match: null }) }), call, asset.id, "owner");
  expect(await reply.json()).toEqual({ version: 2, decisions: [] });
  const [saved] = await call.read(tx => tx.query<{ body: string }>("SELECT body::text AS body FROM noticeos.config_documents WHERE document_key = $1", [key]));
  expect(JSON.parse(saved!.body)).toEqual({ decisions: [answer("orbital-relay")] });

  // A damaged answer about a known source is never read as no answer.
  await store([{ ...answer("gsc"), match: "no" }]);
  await expect(loadSourceMatches(call, asset)).rejects.toThrow("Invalid source matches.");
});
