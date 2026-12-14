// @vitest-environment node
import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { openWorkspaceStore, type WorkspaceStore } from "@noticeos/postgres";
import { SITE_COVER_BYTE_LIMIT } from "@noticeos/contract/site-icons";
import { createApi } from "@/lib/api";
import { isHostedStoredRead, towerOperation } from "../../../scripts/workspace-operations.mjs";
import { handleStoredRead } from "../worker/stored-read-route";
import type { TowerConfig } from "../worker/config-source";
import { dailyWorkspaceFixture } from "./alert-daily-cluster.mjs";
import { postgresUnavailable } from "./postgres-store";

const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+sR7kAAAAASUVORK5CYII=";
const digest = createHash("sha256").update(image, "base64").digest("hex");
const path = `/api/assets/guide?cover=${digest}`;
const request = (suffix: string) => new Request("https://tower.example" + suffix);

it("requires a single cover digest on an asset evidence read", async () => {
  expect(isHostedStoredRead(request(path))).toBe(true);
  expect((await towerOperation(request(path))).action).toBe("evidence.read");
  const config = vi.fn(async (): Promise<TowerConfig> => { throw new Error("unexpected read"); });
  const deps = { store: {} as WorkspaceStore, config, compiledTimeZone: "UTC" };
  for (const bad of [path + "&view=overview", path + "&cover=" + digest, path + "&workspace=other",
    path.replace("guide", "%2F"), path.replace("guide", "%"), path.slice(0, -1), path.replace(digest, digest.toUpperCase())]) {
    expect((await handleStoredRead(request(bad), deps))?.status).toBe(400);
  }
  expect((await handleStoredRead(new Request(request(path), { method: "POST" }), deps))?.status).toBe(405);
  expect(config).not.toHaveBeenCalled();
});

it.skipIf(postgresUnavailable() !== null)("serves only a current or pinned image for the same workspace, product and domain", async () => {
  const cluster = await dailyWorkspaceFixture();
  const [workspaceId, otherId] = cluster.workspaceIds;
  const store = openWorkspaceStore(cluster.url, { workspaceId });
  const other = openWorkspaceStore(cluster.url, { workspaceId: otherId });
  const domain = "guide.example.com";
  let day = 0;
  const record = (cover: unknown, outcome = "no-icon") => store.write(tx => tx.execute(
    `INSERT INTO noticeos.asset_icons (workspace_id, asset_id, read_at, outcome, detail)
     VALUES ($1, 'guide', '2026-01-01'::date + $2::int, $3, $4::json)`,
    [tx.workspaceId, ++day, outcome, JSON.stringify({ cover })]));
  const read = (scope: WorkspaceStore, pin?: string, url = path) => handleStoredRead(request(url), {
    store: scope, compiledTimeZone: "UTC",
    config: async () => ({ dashboard: { sites: { guide: { cover: pin }, notes: { cover: pin } } } }) as unknown as TowerConfig,
  });
  try {
    for (const owner of [store, other]) {
      await owner.write(tx => tx.execute(
        `INSERT INTO noticeos.assets (workspace_id, asset_id, domain, display_name, status)
         VALUES ($1, 'guide', $2, 'Guide', 'live'), ($1, 'notes', 'notes.example.com', 'Notes', 'live')`,
        [tx.workspaceId, domain]));
    }
    const cover = { id: digest, domain, mime: "image/png", bytes: image };
    await record({ ...cover, domain: "old.example.com" });
    await record({ id: digest, domain });
    expect((await read(store, digest))?.status).toBe(404);
    for (const invalid of [{ mime: "image/svg+xml" }, { bytes: "AA==" }]) {
      await record({ ...cover, ...invalid });
      expect((await read(store))?.status).toBe(404);
    }
    const oversized = Buffer.alloc(SITE_COVER_BYTE_LIMIT + 1);
    const tooLarge = createHash("sha256").update(oversized).digest("hex");
    await record({ ...cover, id: tooLarge, bytes: oversized.toString("base64") });
    expect((await read(store, undefined, path.replace(digest, tooLarge)))?.status).toBe(404);
    await record(cover);
    await record({ id: digest, domain });
    await record(undefined, "unreachable");
    const response = await read(store);
    expect(response?.status).toBe(200);
    expect(response?.headers.get("cache-control")).toBe("private, no-store");
    expect(response?.headers.get("x-content-type-options")).toBe("nosniff");
    const api = createApi(async input => {
      expect(input).toBe(path);
      return response!;
    });
    expect(await api.fetchProductCover("guide", digest)).toBe("data:image/png;base64," + image);
    expect((await read(other, digest))?.status).toBe(404);
    expect((await read(store, digest, path.replace("guide", "notes")))?.status).toBe(404);

    await record(undefined);
    expect((await read(store))?.status).toBe(404);
    expect((await read(store, digest))?.status).toBe(200);
  } finally {
    await Promise.all([store.close(), other.close()]);
    await cluster.close();
  }
});
