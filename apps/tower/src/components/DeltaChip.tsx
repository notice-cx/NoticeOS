import { ArrowDown, ArrowUp, Minus } from "lucide-react";
import { type Direction, direction, formatUsd } from "@/lib/format";
import { cn } from "@/lib/utils";

const ICON: Record<Direction, typeof ArrowUp> = {
  up: ArrowUp,
  down: ArrowDown,
  flat: Minus,
};

export interface DeltaChipProps {
  /** Signed magnitude; the arrow shows direction, the text shows |value|. */
  value: number;
  /** Formatter for the magnitude; defaults to whole-dollar USD. */
  render?: (n: number) => string;
  /** Callers opt into a display scale. General performance and pace retain
   * their comparison rules; Wall traffic has a separate direction scale. */
  tone?: ChipTone;
  /** What this movement is, in one sentence: which two windows, over what.
   * It becomes the tooltip and the accessible name, since the arrow is
   * decorative. */
  meaning?: string;
  /** The direction in words beside the magnitude, such as ahead or behind. */
  directionLabel?: string;
  className?: string;
}

/** A trend indicator. The caller chooses its color scale; the glyph always
 * carries direction. A change that prints as zero reads as no change. */
export function DeltaChip({
  value,
  render = (n) => formatUsd(n),
  tone = "neutral",
  meaning,
  directionLabel,
  className,
}: DeltaChipProps) {
  const magnitude = render(Math.abs(value));
  // An arrow or a colour beside a printed zero would contradict it.
  const level = magnitude === render(0);
  const Icon = ICON[level ? "flat" : direction(value)];
  const shownTone = level ? "neutral" : tone;
  return (
    <span
      className={cn(
        "inline-flex items-center gap-0.5 text-sm font-medium tabular-nums text-foreground",
        TONE_CLASS[shownTone],
        className,
      )}
      data-tone={shownTone}
      title={meaning}
      aria-label={meaning}
    >
      <Icon className="size-3.5" aria-hidden />
      {magnitude}
      {directionLabel ? ` ${directionLabel}` : null}
    </span>
  );
}

export type PerformanceTone =
  | "neutral"
  | "positive-subtle"
  | "positive"
  | "positive-strong"
  | "negative-subtle"
  | "negative"
  | "negative-strong";

/**
 * Today's completed hours against the same hours on the same weekday last
 * week. A comparison, never an alert: "behind" borrows the warn hue through its
 * own token, and the arrow and % always ride beside the colour.
 */
export type PaceTone = "pace-on" | "pace-behind" | "pace-far-behind";

export type ChipTone = PerformanceTone | PaceTone | "wall-traffic-decline";

const TONE_CLASS: Record<ChipTone, string> = {
  neutral: "data-[tone=neutral]:text-foreground",
  "positive-subtle":
    "data-[tone=positive-subtle]:text-trend-positive-subtle",
  positive: "data-[tone=positive]:text-trend-positive-medium",
  "positive-strong":
    "data-[tone=positive-strong]:text-trend-positive",
  "negative-subtle":
    "data-[tone=negative-subtle]:text-trend-negative-subtle",
  negative: "data-[tone=negative]:text-trend-negative-medium",
  "negative-strong":
    "data-[tone=negative-strong]:text-trend-negative",
  "wall-traffic-decline": "data-[tone=wall-traffic-decline]:text-urgent",
  "pace-on": "data-[tone=pace-on]:text-pace-on",
  "pace-behind": "data-[tone=pace-behind]:text-pace-behind",
  "pace-far-behind": "data-[tone=pace-far-behind]:text-pace-far-behind",
};

/**
 * The tone's colour for something else drawn in it (a pace line, wash or
 * point). The element carries `data-tone={tone}` like the chip, so both read
 * the one table above.
 */
export function performanceToneClass(tone: ChipTone): string {
  return cn("text-foreground", TONE_CLASS[tone]);
}

/** Below this share of last week's same hours, it is far behind. */
export const PACE_FAR_RATIO = 0.6;

/** The direction of a finite comparable pace; no verdict for missing data. */
export function paceDirectionLabel(percent: number): "ahead" | "behind" | "on pace" | null {
  if (!Number.isFinite(percent)) return null;
  return percent > 0 ? "ahead" : percent < 0 ? "behind" : "on pace";
}

/**
 * The one derivation of a pace's step. Takes the signed percent
 * `intradayUsersPace` states, so the ratio is `1 + percent / 100`: positive is
 * ahead, zero neutral, every deficit behind, and below `PACE_FAR_RATIO` far
 * behind, compared in whole basis points (−40% is behind).
 */
export function paceTone(percent: number): PaceTone | "neutral" {
  if (!Number.isFinite(percent) || percent === 0) return "neutral";
  if (percent > 0) return "pace-on";
  const basisPoints = Math.round((100 + percent) * 100);
  if (basisPoints >= Math.round(PACE_FAR_RATIO * 10_000)) return "pace-behind";
  return "pace-far-behind";
}

/** Three steps communicate materiality without implying more precision than a
 * compact chart can support. Callers provide a signed percent. */
export function performanceTone(percent: number): PerformanceTone {
  if (!Number.isFinite(percent) || percent === 0) return "neutral";
  const magnitude = Math.abs(percent);
  const strength = magnitude >= 25 ? "strong" : magnitude >= 10 ? "" : "subtle";
  if (percent > 0) {
    return strength === "strong"
      ? "positive-strong"
      : strength === "subtle"
        ? "positive-subtle"
        : "positive";
  }
  return strength === "strong"
    ? "negative-strong"
    : strength === "subtle"
      ? "negative-subtle"
      : "negative";
}
