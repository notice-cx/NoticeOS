/**
 * The Wall's composition as a document, shared by the renderer (`/wall`), the
 * choice in Settings and every write path, which all refuse what
 * `validateWallLayout` refuses.
 *
 * A typed re-export only: the runtime lives in `scripts/wall-layout.mts`, so
 * the config pipeline runs the same rule without a build step.
 */

export {
  DEFAULT_WALL_LAYOUT,
  DEFAULT_WALL_TV_PREVIEW,
  EMPTY_WALL_CONFIG,
  RETIRED_WALL_WIDGET_TYPES,
  WALL_LAYOUT_HISTORY_MAX,
  WALL_LAYOUT_POINTER,
  WALL_PRESETS,
  WALL_RETIRED_WARNING,
  WALL_TV_HEIGHT,
  WALL_TV_WIDTH,
  WALL_WIDGET_LIBRARY,
  WALL_WIDGET_TYPES,
  isWallColumn,
  parseWallConfig,
  replacementWallLayout,
  sameWallLayout,
  validateWallLayout,
  wallLayoutNamesRetired,
  wallLayoutWidgets,
  wallOpRefusal,
  wallWidgetSpec,
  wallTvViewport,
  wallWeatherSettings,
  wallMetricTiles,
  withSavedWallLayout,
} from "../../../scripts/wall-layout.mjs";

export type {
  WallColumn,
  WallColumnRow,
  WallConfig,
  WallLayout,
  WallPresetId,
  WallWeatherSettings,
  WallTvPreview,
  WallRow,
  WallSlot,
  WallWidget,
  WallWidgetSettings,
  WallWidgetType,
  WallMetricTile,
  WallMetricSource,
} from "../../../scripts/wall-layout.mjs";
