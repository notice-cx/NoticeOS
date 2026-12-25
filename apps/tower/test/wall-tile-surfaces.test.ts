// @vitest-environment node
import { describe, expect, it } from "vitest";
import { DEFAULT_WALL_LAYOUT, parseWallConfig, sameWallLayout, validateWallLayout, withSavedWallLayout } from "@shared/wall-layout";

describe("Wall tile surfaces", () => {
  it("keeps old layouts unchanged and treats absent surfaces as shown", () => {
    expect(parseWallConfig({ layout: DEFAULT_WALL_LAYOUT, history: [] }).layout).not.toHaveProperty("tileSurfaces");
    expect(sameWallLayout(DEFAULT_WALL_LAYOUT, { ...DEFAULT_WALL_LAYOUT, tileSurfaces: true })).toBe(true);
    expect(sameWallLayout(DEFAULT_WALL_LAYOUT, { ...DEFAULT_WALL_LAYOUT, tileSurfaces: false })).toBe(false);
  });
  it.each([null, 0, 1, "false", {}])("rejects invalid surface state %j", tileSurfaces => {
    expect(validateWallLayout({ ...DEFAULT_WALL_LAYOUT, tileSurfaces }).ok).toBe(false);
  });
  it("keeps hidden surfaces and transparency through saved versions", () => {
    const original = { ...structuredClone(DEFAULT_WALL_LAYOUT), tileTransparency: 50 };
    const hidden = { ...structuredClone(original), tileSurfaces: false };
    const saved = withSavedWallLayout({ layout: original, history: [] }, hidden, "Hide surfaces", "2026-10-24T00:00:00Z");
    expect(parseWallConfig(JSON.parse(JSON.stringify(saved)))).toEqual(saved);
    expect(saved.history[0]!.layout).toEqual(original);
  });
});
