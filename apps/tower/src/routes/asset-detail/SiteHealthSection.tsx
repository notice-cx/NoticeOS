import { Ban, Check } from "lucide-react";
import type {
  HygieneCheckHistory,
  HygieneHistory,
  HygienePageSpeed,
  HygieneSecurityHeaders,
  HygieneStatus,
} from "@shared/asset-detail";
import type { SeriesPointOrGap } from "@shared/surface";
import { CADENCE_HOURS } from "@shared/wall";
import { AgeBadge } from "@/components/AgeBadge";
import { InfoTooltip } from "@/components/InfoTooltip";
import { StateChip, type StateTone } from "@/components/StateChip";
import { Sparkline } from "@/components/surface/Sparkline";
import { formatInt, formatSeriesDate } from "@/lib/format";
import { cn } from "@/lib/utils";
import { Eyebrow, Panel } from "@/routes/asset-detail/shared";

/**
 * The four hygiene statuses, in words and in colour.
 *
 * `error` and `unreachable` stay apart, exactly as they are at rest: "the origin
 * answered, but not with anything usable" is evidence about the asset, and
 * "we never reached the origin" is evidence about the fetch. Only the first is
 * an accusation, so only the first takes the error tone; a night we could not
 * look reads muted, because a gap in observation is not a finding.
 */
const HYGIENE_STATE: Record<HygieneStatus, { label: string; tone: StateTone }> = {
  ok: { label: "Fine", tone: "affirmative" },
  warn: { label: "Flagged", tone: "caution" },
  error: { label: "Bad response", tone: "critical" },
  unreachable: { label: "Not reached", tone: "na" },
};

/** A series of fewer than three points is a number, not a shape. */
const HYGIENE_MIN_SERIES = 3;

/**
 * One check's measured series, as a number and — when there is enough of it to
 * be a shape — a line.
 *
 * A failed check retains its dated empty position rather than becoming zero
 * or disappearing between successful checks.
 */
function HygieneSeries({
  history,
  unit,
  ariaLabel,
  nowMs,
}: {
  history: HygieneCheckHistory;
  unit: string;
  ariaLabel: string;
  nowMs: number;
}) {
  const points: SeriesPointOrGap[] = history.readings.map((reading) => ({ t: reading.date, v: reading.value }));
  const observations = points.filter((point) => point.v !== null).length;
  const latest = history.latest;
  const state = latest ? HYGIENE_STATE[latest.status] : null;
  return (
    <div
      className="min-w-0 border-t border-border/60 pt-3"
      data-hygiene-check={history.check}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <Eyebrow>{ariaLabel}</Eyebrow>
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          {state ? <StateChip label={state.label} tone={state.tone} subject={`hygiene:${history.check}`} /> : null}
          <AgeBadge
            iso={latest?.observedAt ?? null}
            cadenceHours={CADENCE_HOURS.hygiene}
            nowMs={nowMs}
          />
        </div>
      </div>
      {/* The small-multiple value: `text-xl` and not the 28px KPI type,
          because three of these sit in one strip. */}
      <div className="mt-2 flex flex-col gap-0.5">
        <span className="text-xl font-semibold tabular-nums">
          {latest?.value !== null && latest?.value !== undefined
            ? formatInt(latest.value)
            : "—"}
        </span>
        <span className="text-xs text-muted-foreground">
          {latest ? unit : "never checked"}
        </span>
      </div>
      {/* The full-width sparkline: the line is the shape; the number above it
          is the number. */}
      {observations >= HYGIENE_MIN_SERIES ? (
        <Sparkline
          className="mt-2"
          data={points}
          size="wide"
          area
          readout
          format={(value) => `${formatInt(value)} ${unit}`}
          ariaLabel={`${ariaLabel} over the stored nightly history`}
        />
      ) : null}
      {observations >= HYGIENE_MIN_SERIES ? (
        <InfoTooltip className="mt-1" label={`${ariaLabel} trend details`} trigger="7-day average">{formatSeriesDate(points[0]!.t)}–{formatSeriesDate(points.at(-1)!.t)} · observed checks only</InfoTooltip>
      ) : null}
    </div>
  );
}

/** Header names as sites write them. */
const SECURITY_HEADER_LABELS: Record<string, string> = {
  "strict-transport-security": "Strict-Transport-Security",
  "content-security-policy": "Content-Security-Policy",
  "x-content-type-options": "X-Content-Type-Options",
  "x-frame-options": "X-Frame-Options",
  "referrer-policy": "Referrer-Policy",
  "permissions-policy": "Permissions-Policy",
};

/** Which of the six security headers the home page sent on its newest judged
 * reading, the missing ones named. */
function SecurityHeadersTile({
  history,
  headers,
  nowMs,
}: {
  history: HygieneCheckHistory | undefined;
  headers: HygieneSecurityHeaders | null;
  nowMs: number;
}) {
  const latest = history?.latest ?? null;
  const state = latest ? HYGIENE_STATE[latest.status] : null;
  const sent = headers?.headers.filter((header) => header.present).length ?? 0;
  const missing = headers?.headers.filter((header) => !header.present) ?? [];
  return (
    <div className="min-w-0 border-t border-border/60 pt-3" data-hygiene-check="security-headers">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <Eyebrow>Security headers</Eyebrow>
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          {state ? <StateChip label={state.label} tone={state.tone} subject="hygiene:security-headers" /> : null}
          <AgeBadge iso={latest?.observedAt ?? null} cadenceHours={CADENCE_HOURS.hygiene} nowMs={nowMs} />
        </div>
      </div>
      <div className="mt-2 flex flex-col gap-0.5">
        <span className="text-xl font-semibold tabular-nums">
          {headers ? `${sent} of ${headers.headers.length}` : "—"}
        </span>
        <span className="text-xs text-muted-foreground">
          {headers ? "sent by the home page" : latest ? "not read yet" : "never checked"}
        </span>
      </div>
      {missing.length > 0 ? (
        <p className="mt-2 mb-0 break-words text-xs text-muted-foreground" data-hygiene-missing-headers>
          Missing: {missing.map((header) => SECURITY_HEADER_LABELS[header.name] ?? header.name).join(", ")}
        </p>
      ) : null}
    </div>
  );
}

type VitalRating = "good" | "needs improvement" | "poor";

/** Google's published thresholds for each p75: good at or under the first,
 * poor over the second. */
const VITAL_THRESHOLDS = { lcp: [2500, 4000], inp: [200, 500], cls: [0.1, 0.25] } as const;

function vitalRating(metric: keyof typeof VITAL_THRESHOLDS, value: number): VitalRating {
  const [good, poor] = VITAL_THRESHOLDS[metric];
  return value <= good ? "good" : value > poor ? "poor" : "needs improvement";
}

const VITAL_INK: Record<VitalRating, string> = {
  good: "text-foreground",
  "needs improvement": "text-warn",
  poor: "text-error",
};

const VITAL_ROWS = [
  { metric: "lcp", label: "Largest paint (LCP)", format: (v: number) => `${(v / 1000).toFixed(1)} s` },
  { metric: "inp", label: "Response to input (INP)", format: (v: number) => `${formatInt(v)} ms` },
  { metric: "cls", label: "Layout shift (CLS)", format: (v: number) => v.toFixed(2) },
] as const;

/** The site's page speed as real Chrome users saw it: the 75th percentile of
 * each vital, with its rating word. */
function PageSpeedTile({ speed, nowMs }: { speed: HygienePageSpeed | null; nowMs: number }) {
  const vitals = speed?.vitals ?? null;
  return (
    <div className="min-w-0 border-t border-border/60 pt-3" data-hygiene-check="crux-vitals">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <Eyebrow>Page speed</Eyebrow>
        <AgeBadge iso={speed?.observedAt ?? null} cadenceHours={CADENCE_HOURS.hygiene} nowMs={nowMs} />
      </div>
      {speed === null ? (
        <span className="mt-2 block text-xs text-muted-foreground">not measured yet</span>
      ) : vitals === null ? (
        <span className="mt-2 block text-xs text-muted-foreground">Too few Chrome visits to measure</span>
      ) : (
        <>
          <ul className="mt-2 flex flex-col gap-1">
            {VITAL_ROWS.map(({ metric, label, format }) => {
              const value = vitals[metric];
              const rating = value === null ? null : vitalRating(metric, value);
              return (
                <li key={metric} className="flex items-center justify-between gap-2 text-xs" data-hygiene-vital={metric}>
                  <span className="min-w-0 break-words text-muted-foreground">{label}</span>
                  <span className="flex shrink-0 items-baseline gap-1.5">
                    <span className="font-medium tabular-nums">{value === null ? "—" : format(value)}</span>
                    {rating ? <span className={cn("font-medium", VITAL_INK[rating])}>{rating}</span> : null}
                  </span>
                </li>
              );
            })}
          </ul>
          <span className="mt-2 block text-xs text-muted-foreground">
            75th percentile · {speed.formFactor === "DESKTOP" ? "desktops" : "phones"}
          </span>
        </>
      )}
    </div>
  );
}

/**
 * The nightly served-layer history. A rule fires on a step change; only the
 * history shows a slope. Read-only and absent when empty: the Tower cannot run
 * a check, so a section with no readings is a dead end rather than an
 * invitation.
 */
export function SiteHealthSection({
  hygiene,
  nowMs,
}: {
  hygiene: HygieneHistory | null;
  nowMs: number;
}) {
  // The hourly uptime check writes the home-page reading on its own; this
  // section is the nightly sweep's history, so it waits for that sweep rather
  // than drawing two "never" tiles on a new site.
  if (!hygiene || (hygiene.robots.latest === null && hygiene.sitemap.latest === null && !hygiene.pageSpeed)) return null;
  const robotsState = hygiene.robots.latest
    ? HYGIENE_STATE[hygiene.robots.latest.status]
    : null;
  return (
    <Panel title="Page checks" count={`last ${hygiene.windowDays} days`}>
      <div className="grid gap-6 sm:grid-cols-3">
        <HygieneSeries
          history={hygiene.htmlDepth}
          unit="words of visible text"
          ariaLabel="Served home page"
          nowMs={nowMs}
        />

        <div
          className="min-w-0 border-t border-border/60 pt-3"
          data-hygiene-check="robots-ai-access"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <Eyebrow>AI crawler access</Eyebrow>
            <div className="flex flex-wrap items-center justify-end gap-1.5">
              {robotsState ? (
                <StateChip label={robotsState.label} tone={robotsState.tone} subject="hygiene:robots-ai-access" />
              ) : null}
              <AgeBadge
                iso={hygiene.robots.latest?.observedAt ?? null}
                cadenceHours={CADENCE_HOURS.hygiene}
                nowMs={nowMs}
              />
            </div>
          </div>
          {hygiene.bots.length === 0 ? (
            <span className="mt-2 block text-xs text-muted-foreground">
              No robots.txt to resolve — nothing is claimed about any crawler.
            </span>
          ) : (
            <ul className="mt-2 flex flex-col gap-1">
              {hygiene.bots.map((bot) => (
                <li
                  key={bot.bot}
                  className="flex items-center justify-between gap-2 text-xs"
                  data-hygiene-bot={bot.bot}
                >
                  <span className="min-w-0 break-words text-muted-foreground">{bot.bot}</span>
                  {/* Glyph and word: allowed/blocked survives a screenshot with
                      the colour stripped. */}
                  <span
                    className={cn(
                      "flex shrink-0 items-center gap-1 font-medium",
                      bot.allowed ? "text-foreground" : "text-error",
                    )}
                  >
                    {bot.allowed ? (
                      <Check className="size-3.5" aria-hidden />
                    ) : (
                      <Ban className="size-3.5" aria-hidden />
                    )}
                    {bot.allowed ? "allowed" : "blocked"}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>

        <HygieneSeries
          history={hygiene.sitemap}
          unit="URLs listed"
          ariaLabel="Sitemap"
          nowMs={nowMs}
        />

        <SecurityHeadersTile history={hygiene.securityHeaders} headers={hygiene.headers ?? null} nowMs={nowMs} />

        <PageSpeedTile speed={hygiene.pageSpeed ?? null} nowMs={nowMs} />
      </div>
    </Panel>
  );
}
