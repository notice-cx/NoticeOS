// The TV's arrangements as Settings offers them: three presets, and the layout
// an installation saved for itself. Choosing one writes the same `/wall`
// document `/wall` draws, and never discards a layout nobody could rebuild.

import type { JsonValue } from "@shared/changeset";
import type { DashboardConfig } from "@shared/dashboard";
import {
  EMPTY_WALL_CONFIG,
  WALL_PRESETS,
  WALL_RETIRED_WARNING,
  parseWallConfig,
  sameWallLayout,
  wallLayoutWidgets,
  wallWeatherSettings,
  withSavedWallLayout,
  type WallConfig,
  type WallLayout,
  type WallPresetId,
} from "@shared/wall-layout";
import { wallWithAttentionStrip } from "@/lib/wall-attention-layout";

/** `/wall` as the store holds it, beside what the TV draws for it. */
export interface SavedWall {
  /** The Save's `expect`: the guard compares against what is in the store, not
   * a normalization of it. `null` when nothing is saved. */
  raw: JsonValue;
  config: WallConfig;
  /** Why the TV draws the default instead of the saved layout; else null. */
  replaced: { label: string; reason: string } | null;
}

/**
 * Read the saved layout. One the Tower refused, or one naming a retired
 * widget, arrives as the default drawn in its place with the value as stored
 * beside it, and that value is the guard: a Save guarded by the default would
 * be refused by a store that never held it.
 */
export function readSavedWall(dashboard: DashboardConfig): SavedWall {
  const shown = (dashboard as { wall?: JsonValue }).wall ?? null;
  const refused = dashboard.refused?.wall;
  let config: WallConfig;
  try {
    config = shown === null ? EMPTY_WALL_CONFIG : parseWallConfig(shown);
  } catch (err) {
    const reason = err instanceof Error ? err.message : "The saved layout could not be read.";
    return { raw: shown, config: EMPTY_WALL_CONFIG, replaced: { label: "Saved layout is invalid", reason } };
  }
  const drawn = { layout: wallWithAttentionStrip(config.layout), history: config.history };
  if (refused) {
    return { raw: refused.saved as JsonValue, config: drawn, replaced: { label: "Saved layout is invalid", reason: refused.reason } };
  }
  return {
    raw: config.retired ? (config.retired.saved as JsonValue) : shown,
    config: drawn,
    replaced: config.retired?.replaced
      ? { label: WALL_RETIRED_WARNING, reason: "The saved layout uses widgets the TV dashboard no longer has." }
      : null,
  };
}

export type WallArrangementId = WallPresetId | "own";

export interface WallArrangement {
  id: WallArrangementId;
  label: string;
  layout: WallLayout;
}

const PRESET_LABELS: readonly [WallPresetId, string][] = [
  ["everything", "Portfolio overview"],
  ["product", "Revenue and visitors"],
  ["business", "Health and decisions"],
];

/**
 * A preset's arrangement with the saved layout's own display settings: the
 * weather, the tiles' look and the product rows' background are how a TV was
 * set up, and stay when its arrangement changes.
 */
function presetLayout(id: WallPresetId, saved: WallLayout): WallLayout {
  const { version, rows } = structuredClone(WALL_PRESETS[id]);
  const { version: _version, rows: _rows, ...display } = structuredClone(saved);
  // The validator's own key order, so `sameWallLayout` recognises it once saved.
  const next: WallLayout = { version, rows, ...display };
  const rowBackground = wallLayoutWidgets(saved).find((widget) => widget.type === "sites")?.settings?.rowBackground;
  const sites = wallLayoutWidgets(next).find((widget) => widget.type === "sites");
  if (sites && rowBackground !== undefined) sites.settings = { ...sites.settings, rowBackground };
  return next;
}

/** A layout under the TV's present weather: turning the weather off is a
 * choice about the TV, so no other layout brings an older weather back. */
function underWeatherOf(tv: WallLayout, layout: WallLayout): WallLayout {
  const { weather: _older, ...rest } = layout;
  return tv.weather === undefined ? rest : { ...rest, weather: tv.weather };
}

function isPreset(layout: WallLayout): boolean {
  const drawn = wallWithAttentionStrip(layout);
  return PRESET_LABELS.some(([id]) => sameWallLayout(presetLayout(id, drawn), drawn));
}

/**
 * The choices for a saved layout and which one the TV shows. A layout that is
 * none of the presets is offered as "Your layout": the one on the TV, or the
 * newest an earlier choice replaced.
 */
export function wallArrangements(config: WallConfig): { options: WallArrangement[]; current: WallArrangementId } {
  const options: WallArrangement[] = PRESET_LABELS.map(([id, label]) => ({ id, label, layout: presetLayout(id, config.layout) }));
  const current = options.find((option) => sameWallLayout(option.layout, config.layout))?.id ?? "own";
  const own = [config.layout, ...config.history.map((version) => version.layout)].find((layout) => !isPreset(layout));
  if (own) options.push({ id: "own", label: "Your layout", layout: underWeatherOf(config.layout, own) });
  return { options, current };
}

/**
 * The document a choice saves. The layout it replaces joins the saved versions
 * only when it is neither a preset nor already among them, so switching back
 * and forth never pushes an installation's own layout off the end of the list.
 */
export function withWallArrangement(config: WallConfig, chosen: WallArrangement, savedAt: string): WallConfig {
  const kept = isPreset(config.layout)
    || config.history.some((version) => sameWallLayout(underWeatherOf(config.layout, version.layout), config.layout));
  return kept
    ? { layout: chosen.layout, history: config.history }
    : withSavedWallLayout(config, chosen.layout, `Replaced by ${chosen.label}`, savedAt);
}

/** The document a press of the Weather switch saves: the same layout, with its
 * unit and place kept for when the weather is turned on again. */
export function withWallWeather(config: WallConfig, enabled: boolean): WallConfig {
  return { layout: { ...config.layout, weather: { ...wallWeatherSettings(config.layout), enabled } }, history: config.history };
}
