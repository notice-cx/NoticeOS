// @vitest-environment node
// The save Add a product sends after the product exists is one changeset. In
// customer mode it must be one owners and operators may make, whichever answers
// the form was given.

import { expect, it } from "vitest";
import { ASSET_TYPES, DEFAULT_ASSET_TYPE } from "@noticeos/contract/configuration";
import { planWrites, siteDraft } from "@shared/asset-wizard";
import { towerOperation } from "../../../scripts/workspace-operations.mjs";

const catalog = [
  { id: "gsc", label: "Search Console", scope: "property" as const },
  { id: "ga4", label: "Google Analytics", scope: "both" as const },
  { id: "github", label: "GitHub", scope: "portfolio" as const },
];
const entities = [{ slug: "example-ventures", name: "Example Ventures", assets: ["older.example"] }];
const save = (plan: ReturnType<typeof planWrites>) => towerOperation(new Request("https://tower.example/api/config", {
  method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ slug: plan.slug, ops: plan.ops }),
}));

it("classifies every Add a product setup as a change owners and operators may make", async () => {
  const other = ASSET_TYPES.find((type) => type !== DEFAULT_ASSET_TYPE)!;
  const plain = planWrites(siteDraft({ domain: "garden.example", displayName: "Garden", prelaunch: false }), catalog, entities);
  const full = planWrites({
    ...siteDraft({ domain: "garden.example", displayName: "Garden", prelaunch: true, assetType: other }),
    entity: "example-ventures", collection: "pull", pullUrl: "https://garden.example/metrics", pullFormat: "prometheus",
    counters: [{ metric: "signups", label: "Sign-ups" }],
  }, catalog, entities, new Date(), {});
  expect(new Set(full.ops.map((op) => op.file))).toEqual(new Set(["config/integrations.json", "config/signal-panels.json",
    "config/tower.json", "config/counters.json", "config/entities.json", "config/pull.json"]));
  for (const plan of [plain, full]) {
    // Its first data sources decide what is measured, which customer mode
    // gives owners and operators, never viewers, agents or services.
    expect((await save(plan)).action).toBe("measurement.write");
  }
});
