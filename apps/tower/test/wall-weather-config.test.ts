// @vitest-environment node
import { describe, expect, it } from "vitest";
import { DEFAULT_WALL_LAYOUT, parseWallConfig, sameWallLayout, validateWallLayout, wallWeatherSettings, withSavedWallLayout, type WallWeatherSettings } from "@shared/wall-layout";

const fixed: WallWeatherSettings = { enabled: true, unit: "celsius", location: { mode: "fixed", name: "Example City", latitude: 12.5, longitude: -45.5 } };

describe("Wall weather configuration", () => {
  it("reads defaults without changing legacy layouts", () => {
    const legacy = structuredClone(DEFAULT_WALL_LAYOUT);
    expect(validateWallLayout(legacy)).toEqual({ ok: true, layout: legacy });
    const defaults = wallWeatherSettings(legacy);
    expect(defaults).toEqual({ enabled: true, unit: "fahrenheit", location: { mode: "automatic" } });
    defaults.enabled = false;
    expect(wallWeatherSettings(legacy).enabled).toBe(true);
    expect(sameWallLayout(legacy, { ...legacy, weather: wallWeatherSettings(legacy) })).toBe(true);
    expect(legacy).not.toHaveProperty("weather");
  });

  it.each([
    null, {}, { enabled: "yes", unit: "fahrenheit", location: { mode: "automatic" } },
    { ...fixed, unit: "kelvin" }, { ...fixed, location: { mode: "device" } },
    { ...fixed, location: { ...fixed.location, latitude: 91 } },
    { ...fixed, location: { ...fixed.location, longitude: -181 } },
    { ...fixed, location: { ...fixed.location, latitude: NaN } },
    { ...fixed, location: { ...fixed.location, name: " " } },
    { ...fixed, location: { ...fixed.location, name: "x".repeat(161) } },
  ])("rejects malformed weather settings %#", weather => {
    expect(validateWallLayout({ ...DEFAULT_WALL_LAYOUT, weather }).ok).toBe(false);
  });

  it("normalises location fields and copies fixed coordinates into the saved versions", () => {
    const checked = validateWallLayout({ ...DEFAULT_WALL_LAYOUT, weather: { ...fixed, extra: true, location: { ...fixed.location, name: " Example City ", extra: true } } });
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(checked.layout.weather).toEqual(fixed);
    const before = { layout: structuredClone(DEFAULT_WALL_LAYOUT), history: [] };
    const saved = withSavedWallLayout(before, checked.layout, "Weather city", "2026-10-24T00:00:00Z");
    expect(parseWallConfig(JSON.parse(JSON.stringify(saved)))).toEqual(saved);
    expect(saved.history[0]!.layout).toEqual(before.layout);
  });
});
