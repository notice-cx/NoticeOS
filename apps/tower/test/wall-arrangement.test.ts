// @vitest-environment node
// With nothing saved at `/wall`, the TV draws the default; a saved layout
// always wins. Settings offers three presets and the installation's own
// layout, and choosing one never loses the layout it replaces.

import { describe, expect, it } from "vitest";
import {
  DEFAULT_WALL_LAYOUT,
  DEFAULT_WALL_TV_PREVIEW,
  WALL_PRESETS,
  WALL_RETIRED_WARNING,
  parseWallConfig,
  wallLayoutWidgets,
  type WallConfig,
  type WallLayout,
} from "@shared/wall-layout";
import { readDashboardConfig } from "@shared/dashboard";
import { readSavedWall, wallArrangements, withWallArrangement, withWallWeather, type WallArrangementId } from "@/lib/wall-arrangement";
import { drawnLayout } from "@/routes/WallRoute";
import { SAVED_COLUMN_LAYOUT } from "./saved-wall-layout";

const AT = "2026-12-24T00:00:00.000Z";
const RETIRED = { version: 1, rows: [{ id: "one", height: "fill", widgets: [{ id: "clock", type: "clock", width: 1 }] }] };

/** What the store holds after a choice, read back as the page reads it. */
function choose(config: WallConfig, id: WallArrangementId): WallConfig {
  const chosen = wallArrangements(config).options.find((option) => option.id === id);
  if (!chosen) throw new Error(`${id} is not offered`);
  return parseWallConfig(JSON.parse(JSON.stringify(withWallArrangement(config, chosen, AT))));
}

describe("the TV with nothing saved", () => {
  it("draws the default for absent and null layouts", () => {
    expect(drawnLayout({})).toBe(DEFAULT_WALL_LAYOUT);
    expect(drawnLayout({ wall: null })).toBe(DEFAULT_WALL_LAYOUT);
    expect(drawnLayout({ wall: undefined })).toBe(DEFAULT_WALL_LAYOUT);
  });

  it("is Portfolio overview in Settings, saved over nothing", () => {
    const saved = readSavedWall({});
    expect(saved).toEqual({ raw: null, config: { layout: DEFAULT_WALL_LAYOUT, history: [] }, replaced: null });
    const { options, current } = wallArrangements(saved.config);
    expect(current).toBe("everything");
    expect(options.map((option) => option.label)).toEqual(["Portfolio overview", "Revenue and visitors", "Health and decisions"]);
  });
});

describe("choosing an arrangement", () => {
  it("draws the chosen preset on the TV and reads back as the choice", () => {
    for (const id of ["product", "business", "everything"] as const) {
      const next = choose({ layout: DEFAULT_WALL_LAYOUT, history: [] }, id);
      expect(drawnLayout({ wall: next }).rows).toEqual(WALL_PRESETS[id].rows);
      expect(wallArrangements(next).current).toBe(id);
    }
  });

  it("keeps an installation's own layout exactly, however often presets are switched", () => {
    const own: WallConfig = { layout: SAVED_COLUMN_LAYOUT, history: [] };
    expect(wallArrangements(own).current).toBe("own");
    let config = own;
    for (let turn = 0; turn < 30; turn += 1) config = choose(config, turn % 2 ? "business" : "product");
    expect(config.history.map((version) => version.layout)).toEqual([SAVED_COLUMN_LAYOUT]);
    const back = choose(config, "own");
    expect(back.layout).toEqual(SAVED_COLUMN_LAYOUT);
    expect(wallArrangements(back)).toMatchObject({ current: "own" });
    // Leaving it a second time adds no second copy.
    expect(choose(back, "product").history).toEqual(back.history);
  });

  it("offers the newest own layout an earlier choice replaced, and none where there never was one", () => {
    const older: WallLayout = { version: 1, rows: [{ id: "only", height: "fill", widgets: [{ id: "sites", type: "sites", width: 1 }] }] };
    const { options } = wallArrangements({
      layout: WALL_PRESETS.product,
      history: [
        { savedAt: AT, reason: "", layout: DEFAULT_WALL_LAYOUT },
        { savedAt: AT, reason: "", layout: SAVED_COLUMN_LAYOUT },
        { savedAt: AT, reason: "", layout: older },
      ],
    });
    expect(options.at(-1)).toEqual({ id: "own", label: "Your layout", layout: SAVED_COLUMN_LAYOUT });
  });

  it("keeps the TV's weather, tile look, row background and saved screen sizes when the arrangement changes", () => {
    const layout: WallLayout = structuredClone(DEFAULT_WALL_LAYOUT);
    Object.assign(layout, {
      tileTransparency: 50,
      tileSurfaces: false,
      tvPreview: structuredClone(DEFAULT_WALL_TV_PREVIEW),
      weather: { enabled: true, unit: "celsius", location: { mode: "fixed", name: "Example City", latitude: 12.5, longitude: -45.5 } },
    });
    wallLayoutWidgets(layout).find((widget) => widget.type === "sites")!.settings = { rowBackground: false };
    const config = parseWallConfig({ layout, history: [] });
    expect(wallArrangements(config).current).toBe("everything");
    const next = choose(config, "product");
    const { rows: _before, ...display } = layout;
    expect(next.layout).toMatchObject(display);
    expect(wallLayoutWidgets(next.layout).find((widget) => widget.type === "sites")!.settings).toEqual({ rowBackground: false });
    expect(wallArrangements(next).current).toBe("product");
    expect(next.history).toEqual([]);
  });

  it("leaves the weather Off through every arrangement, an own layout saved with it On included", () => {
    const celsius = { enabled: true, unit: "celsius", location: { mode: "fixed", name: "Example City", latitude: 12.5, longitude: -45.5 } } as const;
    const own: WallLayout = { ...SAVED_COLUMN_LAYOUT, weather: celsius };
    let config = parseWallConfig(withWallWeather(choose({ layout: own, history: [] }, "product"), false));
    expect(config.layout.weather).toEqual({ ...celsius, enabled: false });
    expect(wallArrangements(config).current).toBe("product");
    for (const id of ["own", "business", "own"] as const) {
      config = choose(config, id);
      expect(config.layout.weather, id).toEqual({ ...celsius, enabled: false });
      expect(wallArrangements(config).current).toBe(id);
      expect(config.history).toHaveLength(1);
    }
    expect(withWallWeather(config, true).layout).toEqual(own);
  });

  it("recognises the default saved before Attention moved above the products as Portfolio overview", () => {
    const old = structuredClone(DEFAULT_WALL_LAYOUT);
    const [business, side] = old.rows[1]!.widgets;
    if (business?.type !== "column" || side?.type !== "column") throw new Error("Expected the default's two columns");
    side.rows.splice(1, 0, business.rows.splice(1, 1)[0]!);
    const saved = readSavedWall(readDashboardConfig({ wall: { layout: old, history: [] } }));
    expect(wallArrangements(saved.config).current).toBe("everything");
    expect(saved.raw).toEqual({ layout: old, history: [] });
  });
});

describe("a saved layout the TV cannot draw", () => {
  it("is named as invalid, and a choice is guarded by the value as stored", () => {
    const wall = { layout: { version: 1, rows: [] }, history: [{ savedAt: AT, reason: "", layout: SAVED_COLUMN_LAYOUT }] };
    const saved = readSavedWall(readDashboardConfig({ wall }));
    expect(saved.raw).toEqual(wall);
    expect(saved.replaced).toEqual({ label: "Saved layout is invalid", reason: expect.stringContaining("at least one row") });
    // The version that still reads is offered back.
    expect(wallArrangements(saved.config).options.at(-1)).toMatchObject({ id: "own", layout: SAVED_COLUMN_LAYOUT });
  });

  it("keeps its weather Off on the layout drawn in its place", () => {
    const weather = { enabled: false, unit: "fahrenheit", location: { mode: "automatic" } };
    for (const broken of [{ version: 1, rows: [], weather }, { ...RETIRED, weather }]) {
      const dashboard = readDashboardConfig({ wall: { layout: broken, history: [] } });
      expect(drawnLayout(dashboard)).toEqual({ ...DEFAULT_WALL_LAYOUT, weather });
      expect(choose(readSavedWall(dashboard).config, "product").layout.weather).toEqual(weather);
    }
  });

  it("naming a retired tile is drawn as the default, and a choice is guarded by the value as stored", () => {
    const wall = { layout: RETIRED, history: [] };
    const saved = readSavedWall(readDashboardConfig({ wall }));
    expect(saved.config.layout).toEqual(DEFAULT_WALL_LAYOUT);
    expect(saved.raw).toEqual(wall);
    expect(saved.replaced?.label).toBe(WALL_RETIRED_WARNING);
    // `retired` is what a read says about the store, so it is never written.
    expect(choose(saved.config, "product")).not.toHaveProperty("retired");
  });
});
