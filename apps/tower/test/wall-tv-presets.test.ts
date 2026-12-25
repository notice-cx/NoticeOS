// @vitest-environment node
import { describe, expect, it } from "vitest";
import { DEFAULT_WALL_LAYOUT, DEFAULT_WALL_TV_PREVIEW, sameWallLayout, validateWallLayout, wallTvViewport, type WallTvPreview } from "@shared/wall-layout";

const preview = (): WallTvPreview => structuredClone(DEFAULT_WALL_TV_PREVIEW);
const selected = () => ({ ...preview(), selectedId: "4k-200" });
const check = (tvPreview: unknown) => validateWallLayout({ ...DEFAULT_WALL_LAYOUT, tvPreview });

// Layouts saved by the former editor carry the screen size it previewed them
// at. Nothing draws it now, and every layout that holds one still reads.
describe("screen sizes in saved layouts", () => {
  it("calculates CSS viewport sizes from physical pixels and scaling", () => {
    expect(DEFAULT_WALL_TV_PREVIEW.presets.map(wallTvViewport)).toEqual([
      { width: 1920, height: 1080 }, { width: 1920, height: 1080 }, { width: 3840, height: 2160 }, { width: 2560, height: 1440 }, { width: 1280, height: 720 },
    ]);
    expect(wallTvViewport({ id: "custom", name: "Custom", width: 1920, height: 1080, scale: 175 })).toEqual({ width: 1097, height: 617 });
  });

  it("retains profile names, stable ids, order and selected metadata exactly", () => {
    const tvPreview = { selectedId: "custom", presets: [{ id: "custom", name: " Desk display ", width: 640, height: 360, scale: 200 }] };
    const layout = { ...DEFAULT_WALL_LAYOUT, tvPreview };
    expect(check(tvPreview)).toEqual({ ok: true, layout });
    expect(sameWallLayout(DEFAULT_WALL_LAYOUT, { ...DEFAULT_WALL_LAYOUT, tvPreview: preview() })).toBe(false);
    expect(sameWallLayout({ ...DEFAULT_WALL_LAYOUT, tvPreview: preview() }, { ...DEFAULT_WALL_LAYOUT, tvPreview: selected() })).toBe(false);
  });

  it.each([
    null, {}, { selectedId: "missing", presets: preview().presets }, { selectedId: "custom", presets: [] },
    { selectedId: "1080p-100", presets: [...preview().presets, preview().presets[0]] },
    { selectedId: "tv-0", presets: Array.from({ length: 13 }, (_, index) => ({ ...preview().presets[0], id: `tv-${index}` })) },
  ])("rejects malformed lists and selection: %j", value => { expect(check(value).ok).toBe(false); });

  it.each([
    { id: "Bad id" }, { id: "a".repeat(33) }, { name: " " }, { name: "a".repeat(61) },
    { width: 639 }, { width: 7681 }, { width: 1920.5 }, { height: 359 }, { height: 4321 }, { height: Infinity },
    { scale: 49 }, { scale: 301 }, { scale: 100.5 }, { width: 640, height: 360, scale: 201 },
  ])("rejects invalid profile fields: %j", patch => {
    const preset = { ...preview().presets[0]!, ...patch };
    expect(check({ selectedId: preset.id, presets: [preset] }).ok).toBe(false);
  });
});
