import { Check, EyeOff, Lock, TriangleAlert, Tv } from "lucide-react";
import { useId, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import type { FileJsonSetOp, JsonValue } from "@shared/changeset";
import type { DashboardConfig } from "@shared/dashboard";
import {
  WALL_LAYOUT_POINTER,
  wallLayoutWidgets,
  wallWeatherSettings,
  wallWidgetSpec,
  type WallConfig,
  type WallLayout,
  type WallWeatherSettings,
} from "@shared/wall-layout";
import { InlineSaveState, type InlineSave } from "@/components/InlineSaveState";
import { StateChip } from "@/components/StateChip";
import { TV_ITEM } from "@/components/nav-items";
import { Button } from "@/components/ui/button";
import { fieldClass } from "@/components/ui/field";
import { pillChoiceClass, pillChoiceStateClass } from "@/components/ui/pill";
import { useFieldConfigSave, type FieldUndoOutcome } from "@/hooks/useConfigSave";
import { useConfigWritable } from "@/hooks/useConfigWritable";
import { useBrowserRuntime, useDemoReadonly } from "@/lib/browser-context";
import { readSavedWall, wallArrangements, withWallArrangement, withWallWeather, type SavedWall } from "@/lib/wall-arrangement";
import { cn } from "@/lib/utils";
import { SettingsPanel } from "@/routes/settings/SettingsPanel";

/** What an arrangement puts on the TV, top to bottom, each named once. */
function widgetsOf(layout: WallLayout): string {
  return [...new Set(wallLayoutWidgets(layout).map((widget) => wallWidgetSpec(widget.type).label))].join(" · ");
}

/** Whom the TV asks for its weather. */
function weatherSources({ location }: WallWeatherSettings): string {
  return location.mode === "fixed"
    ? `When on, the TV asks open-meteo.com for the forecast in ${location.name}.`
    : "When on, the TV asks freeipapi.com where it is and open-meteo.com for the forecast.";
}

type TvField = "TV layout" | "TV weather";

/**
 * What the TV dashboard draws: its arrangement, and whether it shows the
 * weather. Each choice saves as it is made, with Undo beside it. An
 * installation's own saved layout is one of the arrangements, so moving to a
 * preset and back loses nothing.
 */
export function WallLayoutPanel({ dashboard }: { dashboard: DashboardConfig }) {
  const fieldId = useId();
  const saveField = useFieldConfigSave();
  const { writable } = useConfigWritable();
  const demo = useDemoReadonly();
  const hasWeather = useBrowserRuntime().owner.mode === "standalone" && !demo;
  const read = useMemo(() => readSavedWall(dashboard), [dashboard]);
  // What this panel just wrote, until a newer read arrives: the next choice
  // builds on it and is guarded by it, or a second choice inside that beat
  // would be refused by the first.
  const [written, setWritten] = useState<{ over: DashboardConfig; saved: SavedWall } | null>(null);
  const saved = written?.over === dashboard ? written.saved : read;
  const { options, current } = useMemo(() => wallArrangements(saved.config), [saved]);
  const weather = wallWeatherSettings(saved.config.layout);
  const [saving, setSaving] = useState<TvField | null>(null);
  const [undoing, setUndoing] = useState(false);
  const [outcome, setOutcome] = useState<
    | { field: TvField; kind: "saved"; undo: () => Promise<FieldUndoOutcome>; before: SavedWall }
    | { field: TvField; kind: "refused"; refusal: string }
    | null
  >(null);

  function choose(id: string) {
    const chosen = options.find((option) => option.id === id);
    if (chosen) void save("TV layout", withWallArrangement(saved.config, chosen, new Date().toISOString()));
  }

  async function save(field: TvField, next: WallConfig) {
    if (saving) return;
    const before = saved;
    const value = next as unknown as JsonValue;
    const op: FileJsonSetOp = { kind: "file-json-set", file: "config/tower.json", pointer: WALL_LAYOUT_POINTER, expect: before.raw, value };
    setSaving(field);
    setOutcome(null);
    try {
      const result = await saveField({ ops: [op], label: field, slug: "wall-layout" });
      if (!result.saved) {
        setOutcome({ field, kind: "refused", refusal: result.refusal });
        return;
      }
      setWritten({ over: dashboard, saved: { raw: value, config: next, replaced: null } });
      setOutcome({ field, kind: "saved", undo: result.undo, before });
    } finally {
      setSaving(null);
    }
  }

  async function undo() {
    if (outcome?.kind !== "saved") return;
    setUndoing(true);
    try {
      const back = await outcome.undo();
      if (back.undone) {
        setWritten({ over: dashboard, saved: outcome.before });
        setOutcome(null);
      } else {
        setOutcome({ field: outcome.field, kind: "refused", refusal: back.refusal });
      }
    } finally {
      setUndoing(false);
    }
  }

  const saveOf = (field: TvField): InlineSave => saving === field
    ? { state: "saving" }
    : outcome?.field !== field
      ? { state: "idle" }
      : outcome.kind === "saved"
        ? { state: "saved", undoing, onUndo: () => void undo() }
        : { state: "refused", refusal: outcome.refusal };
  const locked = !writable || saving !== null || undoing;

  return (
    <SettingsPanel
      title="Layout"
      aside={
        <Button asChild variant="outline" size="sm">
          <Link to={TV_ITEM.to}>
            <Tv aria-hidden className="size-4" />
            View TV dashboard
          </Link>
        </Button>
      }
      data-settings-wall-layout
    >
      <div className="flex flex-col gap-5">
        <div className="flex flex-col gap-2">
          {saved.replaced ? (
            <span className="self-start">
              <StateChip
                label={saved.replaced.label}
                tone="critical"
                glyph={<TriangleAlert className="size-3" aria-hidden />}
                title={saved.replaced.reason}
                subject="wall:layout"
              />
            </span>
          ) : null}
          <label htmlFor={fieldId} className="flex items-center gap-1 text-sm font-medium text-foreground">
            What the TV shows
            {writable ? null : (
              <span className="inline-flex items-center text-muted-foreground" data-wall-layout-locked>
                <Lock aria-hidden className="size-3.5" />
                <span className="sr-only">Saves paused</span>
              </span>
            )}
          </label>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {/* While the TV draws the default in place of a layout it cannot
                read, no choice is the saved one: picking any, the default
                included, replaces it. */}
            <select
              id={fieldId}
              className={cn(fieldClass, "w-full sm:w-72")}
              value={saved.replaced ? "" : current}
              disabled={locked}
              onChange={(event) => choose(event.target.value)}
            >
              {saved.replaced ? <option value="" disabled>Choose a layout</option> : null}
              {options.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
            </select>
            <InlineSaveState save={saveOf("TV layout")} subject="field:portfolio:TV layout" />
          </div>
          <p className="text-xs leading-snug text-muted-foreground" data-wall-layout-widgets>
            {widgetsOf(saved.config.layout)}
          </p>
        </div>
        {hasWeather ? (
          <div className="flex flex-col gap-2">
            <span id={`${fieldId}-weather`} className="text-sm font-medium text-foreground">Weather</span>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              {/* A press saves the layout on the TV too, so a layout the TV
                  cannot read is replaced by the choice above, never by this. */}
              <button
                type="button"
                role="switch"
                aria-checked={weather.enabled}
                aria-labelledby={`${fieldId}-weather`}
                disabled={locked || saved.replaced !== null}
                onClick={() => void save("TV weather", withWallWeather(saved.config, !weather.enabled))}
                className={cn(pillChoiceClass, pillChoiceStateClass(weather.enabled), "disabled:opacity-60")}
              >
                {weather.enabled ? <Check aria-hidden className="size-3" /> : <EyeOff aria-hidden className="size-3" />}
                {weather.enabled ? "On" : "Off"}
              </button>
              <InlineSaveState save={saveOf("TV weather")} subject="field:portfolio:TV weather" />
            </div>
            <p className="text-xs leading-snug text-muted-foreground" data-wall-weather-sources>{weatherSources(weather)}</p>
          </div>
        ) : null}
      </div>
    </SettingsPanel>
  );
}
