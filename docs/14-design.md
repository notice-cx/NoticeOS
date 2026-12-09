# Design

*Visual system, token semantics, acceptance criteria and screen layout for the
Control Tower and the TV Wall.*

## The stack

- **Vite + React + TypeScript + React Router.** The Tower Worker and ingest
  Worker run in one workerd runtime behind Vite in development and in the
  pinned Compose image in production.
- **Tailwind v4, CSS-first.** Configuration lives in `@import "tailwindcss"`
  and `@theme inline` in `apps/tower/src/index.css`.
- **UI primitives & charts.** In-repo shadcn-style primitives in
  `apps/tower/src/components/ui/` (Radix for popover/slot, `cmdk` for the
  command palette), inline SVG marks in `components/surface/ChartMarks.tsx`,
  and responsive `Table` (reflows into labelled cards on a phone).
- **Queries, icons, toasts & motion.** TanStack Query with polling,
  `lucide-react` icons, Sonner mounted once via `AppToaster`, and CSS
  transitions/keyframes gated by `motion-safe:` / `motion-reduce:`.
- **Themes.** Dark is the default theme (shared with the TV Wall); `.light` is
  the Tower page variant, and `[data-theme="dark"]` renders dark previews inside
  light pages.

## Tokens

Colour, type and spacing live once in CSS; components consume tokens and never
repeat hex or pixel literals (outside a single-mark token). `pnpm generate`
syncs Precise's `--precise-*` tokens from `@notice-cx/ntasks-ui` into
`apps/tower/public/brand/precise.css`; `apps/tower/public/brand/notice.css`
defines neutrals, brand accent, semantic hues, Inter (`cv05`, `cv08`), radii
(4 / 6 / 8 / 12 px) and motion durations ([brand](brand.md)).
`apps/tower/src/index.css` maps both into `@theme inline` (`THEME_TEXT_SIZES`
in `lib/utils.ts`).

- **Attention (`error` / `warn` / `info`):** Flag severities only (red, amber,
  slate grey), always paired with a word or glyph. `urgent` sits between `warn`
  and `error` for deadline countdowns only. `TaskStatusMark` keeps Precise
  states (amber waiting, red blocked, green done).
- **`milestone` (emerald):** Milestone-kind wins only; never means healthy.
- **Execution & connectivity (`healthy` / `connected` / `error` / neutral):**
  Green marks a completed run or working connection; red marks a failure; grey
  marks paused, skipped, never run or unconfigured. Provider logos identify the
  source and never encode status (`search-bing` sits only beside "Bing").
- **Business identities:** `financial-revenue` (cyan), `traffic` (azure) and
  `financial-cost` (violet) identify what a series measures, regardless of
  direction (`test/brand-identity.test.ts`). `asset-1` through `asset-6` assign
  consistent per-asset series colours in asset ID order.
- **Trend & pace:** `trend-positive` / `trend-negative` (and `pace-on` /
  `pace-behind` / `pace-far-behind`) colour completed like-for-like comparisons;
  the Wall colours known traffic deltas green (>0%), yellow (<10% drop), orange
  (10–25% drop) and red (>=25% drop), with zero and unavailable readings neutral.
- **Surfaces & chart marks:** Cards are flat (`Background`, 1 px inset border,
  12 px radius; `shadow-pop` for popovers, `shadow-raise` for secondary
  buttons, `glass` for chrome only). Charts use `chart-week-band`,
  `chart-distorted` (estimated timezone boundary), `spark`, `viz-track`,
  `viz-grid`, `viz-hatch` (unmeasured, never low), `swatch-light`/`swatch-dark`
  (icon preview only), and `text-wall-*` / `spacing-wall-*` on the TV. Brand
  blue marks primary actions, selection and focus only.

## The acceptance checklist

Every screen is checked at desktop and phone widths against eight questions:

1. Can a reader distinguish good from bad at a glance without reading prose?
2. Is the most consequential item the largest and first element on screen?
3. Does every figure show its baseline/target comparison and recent history?
4. Is time drawn with visible start and end dates on every series or strip?
5. Are items of the same kind grouped into one combined view instead of per-item cards?
6. Is every problem drawn directly on the asset, metric or node it affects?
7. Does every label, figure and sentence fit without clipping or mid-word breaks?
8. Is colour limited to data, state and one primary action per region?

## Principles

- **One subject per screen, chart or graphic first.** The first screenful shows
  the screen's subject using the existing `components/viz/` kit (`HeroChart`,
  `Sparkline`, `BarStrip`, `PaceBar`, `NormalBand`, `SegmentBar`,
  `PortfolioRows`, `HealthGrid`, `EventTimeline`, `FlowGraph`, `DecisionQueue`,
  `StackedWeeks`, `IncidentList`, `ChangeRows`, `FunnelBars`,
  `SessionExploration`, `JourneyMonitor`, `WhyItRanks`, `StatTile`, `KpiStrip`,
  `PageAnswer`, `FinishLine`). Search `apps/tower/src/components/` before
  adding a component; replace an inferior component rather than keeping both.
- **One place per fact.** Each operational or business fact is drawn in full in
  one primary location rather than duplicated across sidebar pages and cards.
- **Materiality floor and silence when healthy.** Rank by severity, freshness
  and money at stake; healthy assets render in neutral ink. On revenue-producing
  assets, findings estimated below the workspace materiality floor (\$25/month)
  stay hidden while outages and failed checks remain surfaced. Missing readings
  render as words ("never", "unknown", "no report owed"), never synthetic zeros;
  incomplete inputs render a dash and one alert (`apps/tower/shared/materiality.ts`).
- **Tabs divide multi-subject views.** `Tabs` renders 16 px semibold labels, an
  accent underline, keyboard navigation (`Arrow`, `Home`, `End`) and >=44 px
  targets, with each tab mapped to a stable URL.

### Screen composition

- **Each message adds information.** State a conclusion once per screen; omit
  summaries or descriptions that paraphrase nearby numbers, labels or controls.
- **Annotate in place & disclose progressively.** Label values, events and
  outage/measurement bands on the chart; show three rows by default with
  in-place expansion and shared tooltips (`InfoTooltip`, `EvidencePopover`).
- **Short flows & responsive containers.** Controls sit on the current step;
  use Undo inside the Tower and preview-then-commit for deploys or spend.
  Components size via `@container` queries, use `tabular-nums` on aligned
  digits, respect `prefers-reduced-motion`, expose keyboard/ARIA controls on
  Radix primitives and `HeroChart`, mount toasts via `AppToaster`, and show
  `PageSkeleton` / `RouteLoading` (after 180 ms) without placeholder digits.

## Surfaces

The Tower consolidates into **4 sidebar destinations** plus **TV Wall** (`/wall`),
with Search (`⌘K`) and theme toggle in the sidebar footer. Every legacy route
and hash redirects to the destination that now holds its content.

- **Home:** Month's revenue (`MoneyHero` with `PaceBar` and `BarStrip`), waiting
  decisions, and open business and page alerts. Single-asset workspaces show that
  asset's Overview strip and main chart directly.
- **Portfolio:** Portfolio-wide health and comparison (`PortfolioRows`),
  aggregated revenue/cost/net ledger, and URL-backed filtering and sorting.
- **Tasks:** Embedded Ntasks web app (`@notice-cx/ntasks-ui`) in Precise; the
  **File a task** composer renders Markdown safely via `MarkdownText`.
- **System:** Three flat tabs — **Integrations & Health** (provider
  connections, source freshness, closed-loop `FlowGraph`, scheduled job grid),
  **Workflows** (analysis runs and diagnostics), and **Settings** (general
  defaults, alert-rule tuner, notifications, budgets, task projects, and
  access/members where hosted).

Each **asset page** consolidates into **3 views** (optional asset views appear
only when that asset has explicit data or configuration for them):

- **Overview:** Asset health summary, primary `StatTile` row, main series chart
  with event/alert/change bands, open alerts, growth/search movement and open
  tasks.
- **Bets & Ledger:** Shipped changes, measurement windows and verdicts on a
  timeline alongside the asset's revenue and cost ledger.
- **Setup:** Connected data sources (`FlowGraph`), technical health readings and
  asset-level settings.

## The Wall

`/wall` is a fixed-height, pure-black (`#000`) display with no buttons, no
pointer requirement, and read-only links only to Home and `/tasks/<id>`.
`WallCanvas` renders a saved layout document or one of `WALL_PRESETS` in
`scripts/wall-layout.mts` (`DEFAULT_WALL_LAYOUT` "Portfolio overview", "Health
and decisions", "Revenue and visitors") plus the workspace's asset order,
scaling on landscape displays and stacking via `stackOrder` on portrait or
phone screens. Run `pnpm audit:wall-fit` after any Wall change.

## Lexicon

Use plain English scoped to the surface level: **business** (Home, Portfolio,
Asset Overview, TV Wall: money, people, bets, verdicts), **operational** (Tasks,
alerts, changes, runs), and **technical** (System: providers, jobs,
credentials, freshness). Never show internal vocabulary (`bead`, `spoke`,
`lane`, `pulse`, `knob`, `poller`, `hub`, `register`, `asset #0`) on screen;
use **Asset** for a portfolio item and **Portfolio** for the collection
(*property* is reserved for GA4/Search Console objects). Enforced by
`scripts/ui-lexicon.test.mjs` and `scripts/ui-noun.test.mjs`.
