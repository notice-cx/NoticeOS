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
  and responsive `Table` (reflows into labelled rows on a phone).
- **Queries, icons, toasts & motion.** TanStack Query with polling,
  `lucide-react` icons, Sonner mounted once via `AppToaster`, and CSS
  transitions/keyframes gated by `motion-safe:` / `motion-reduce:`.
- **Themes.** Dark is the default theme (shared with the TV Wall); `.light` is
  the Tower page variant, and `[data-theme="dark"]` renders dark previews inside
  light pages.

## Tokens

Colour, type and spacing live once in CSS; components use tokens and never
repeat hex or pixel literals (outside a single-mark token). `pnpm generate`
syncs Precise's `--precise-*` tokens from `@notice-cx/ntasks-ui` into
`apps/tower/public/brand/precise.css`; `apps/tower/public/brand/notice.css`
defines neutrals, brand accent, semantic hues, corner radii and motion
durations ([brand](brand.md)). `apps/tower/src/index.css` maps both into
`@theme inline` and enables Inter's `cv05` and `cv08` on `body`.
The signed-in workspace and navigation drawer use warmer neutrals.

- **Compact labels** use `rounded-tag` (8 px) on status labels, counters and
  small icons 20 to 24 px tall.
- **Controls** use `rounded-control` (12 px) on buttons, fields and logo
  tiles. The `md` and `lg` aliases share this radius.
- **Shared selections** use `rounded-panel` (20 px) around the control and the
  widgets it changes. Use the same radius for menus, dialogs and
  popovers. The `xl` and `2xl` aliases share this radius. A nested action
  keeps its control corners. Adjoining segments can share straight edges.
- **Small marks** use `rounded-sm` (4 px) on keyboard hints and chart details.
  Keep circular status dots, avatars, radio buttons and switch ends.

- **Attention (`error` / `warn` / `info`):** Flag severities only (red, amber,
  slate grey), always paired with a word or glyph. `urgent` sits between `warn`
  and `error` for deadline countdowns and for the Wall's 10% to <25%
  traffic-decline case (`wall-traffic-decline` renders `text-urgent`).
  `TaskStatusMark` keeps Precise states (amber waiting, red blocked, green
  done).
- **`milestone` (emerald):** Milestone-kind wins only; never means healthy.
- **Execution & connectivity (`healthy` / `connected` / `error` / neutral):**
  Green marks a completed run or working connection; red marks a failure; grey
  marks paused, skipped, never run or unconfigured. Provider logos identify the
  source and never encode status (`search-bing` sits only beside "Bing").
- **Business identities:** `financial-revenue` (cyan), `traffic` (azure) and
  `financial-cost` (violet) identify what a series measures, regardless of
  direction (`test/brand-identity.test.ts`). `asset-1` through `asset-6` assign
  consistent per-asset series colours in asset ID order.
- **Kinds of visit (Bot Detector):** `traffic` for **Look like people**,
  `unchecked` (ochre) for **No device details**, `unclear` (grey) for **Odd,
  but unclear** and `foreground` for **Likely bots**, in that order from the
  bottom of a stack. `PART` in `BotMarks.tsx` holds the four names and colours,
  and every bar, chart and legend takes them from it. The small daily chart
  draws every bar in the colour of **Likely bots** (`inked` on `BarStrip`),
  because a grey bar would read as **Odd, but unclear**. A day without any has no bar,
  only a thin grey line. Google Analytics gave no
  device details for the second kind, so such a visit never has the colour of a
  person. `unchecked` has the hue of `chart-distorted`, which also marks a limit
  of the measurement, and it is never used for text.
- **Trend & pace:** `trend-positive` / `trend-negative` (and `pace-on` /
  `pace-behind` / `pace-far-behind`) colour completed like-for-like comparisons;
  the Wall colours known traffic deltas green (>0%), yellow (<10% drop), orange
  (10–25% drop via `text-urgent`) and red (>=25% drop), with zero and
  unavailable readings neutral.
- **Surfaces & chart marks** use the page background. Use `shadow-pop` for popovers, `shadow-raise` for secondary
  buttons and `glass` for chrome only. Charts use `chart-week-band`,
  `chart-distorted` (estimated timezone boundary), `spark`, `viz-track`,
  `viz-grid`, `viz-hatch` (unmeasured, never low), `swatch-light`/`swatch-dark`
  (icon preview only), and `text-wall-*` / `spacing-wall-*` on the TV. Brand
  blue marks primary actions, selection and focus only.

### Section boundaries

Ordinary sections, lists, disclosures, and figures sit directly on the page.
Use a heading, aligned edges, and vertical space to group them. Separate
repeated rows with a fine rule when needed. This applies to phone layouts too.

Use a single frame when a shared control changes several widgets. Put the
control and all affected widgets inside it. On **Overview**, the **Traffic
period** selector groups the figures it changes. Monthly net and the latest
report stay outside. Keep individual readings inside the group unframed.
Expanding a list or a single row does not add a frame.

Images can have rounded corners. Keep their captions on the page. Inputs,
buttons, focus outlines, selected options, and floating menus keep visible
edges for interaction.

## The acceptance checklist

Every screen is checked at desktop and phone widths against eight questions:

1. Can a reader distinguish good from bad at a glance without reading prose?
2. Is the most consequential item the largest and first element on screen?
3. Does every figure show its baseline/target comparison and recent history?
4. Is time drawn with visible start and end dates on every series or strip?
5. Does every section frame enclose a shared control and exactly the widgets it changes?
6. Is every problem drawn directly on the asset, metric or node it affects?
7. Does every label, figure and sentence fit without clipping or mid-word breaks?
8. Is colour limited to data, state and one primary action per region?

The browser checks in `apps/tower/e2e/desk-layout.ts` inspect rendered section
borders, backgrounds and shadows. Mark a group with `data-selection-group`
only when it contains a selection control and the related results. The check
still examines each section inside the group. Confirm the control changes
the enclosed results when reviewing a new use.

### Layout fits the content

Use `workspace-page` for shared margins, content width and spacing between
sections. Keep wide tables and charts directly on the page.

Use `ReadingColumn` from `components/surface/SectionLayout.tsx` for short
lists and forms. It limits the distance between a label and its action to
48 rem. Use `SectionPair` for two related sections such as **Data sources**
and **Daily metrics**. They share a row when at least 64 rem is available
inside the page. Below that width they stack in reading order. A single
section keeps the reading width.

Keep the complete product, workspace and task names visible. Allow rows and
labels to grow vertically. Wrap at word boundaries first and use
`wrap-anywhere` for a long domain, filename or other value without spaces.
Reserve `FitLabel` for supporting text that can disappear when it cannot fit.
The phone account button shows the workspace initial and opens a menu with
the full name.

Check the desk, open phone drawer and scrolling TV layout at 820 px and
390 px, including 200% phone text. The isolated browser check in
`apps/tower/e2e/mobile-text-zoom.spec.ts` measures rendered overflow after
the fonts load. Include new screens and tabs in its route list.

## Principles

- **One subject per screen, chart or graphic first.** The first screenful shows
  the screen's subject using the existing kit across `components/surface/`
  (`HeroChart`, `Sparkline`, `KpiStrip`, `PageAnswer`, `FinishLine`),
  `components/viz/` (`BarStrip`, `PaceBar`, `NormalBand`, `PortfolioRows`,
  `EventTimeline`, `FlowGraph`, `DecisionQueue`, `StackedWeeks`,
  `IncidentList`, `ChangeRows`, `FunnelBars`, `StatTile`, `WhyItRanks`,
  `SourceFreshness`), and
  `components/` (`SegmentBar`, `JourneyMonitor`). Search
  `apps/tower/src/components/` before adding a component; replace an inferior
  component rather than keeping both.
- **One place per fact.** Each operational or business fact is drawn in full on
  one page for all products and in one tab for one product. The
  [table below](#where-each-fact-is-drawn-in-full) names them.
- **Materiality and silence when healthy.** Rank by severity, freshness and
  money at stake; healthy assets render in neutral ink. `apps/tower/shared/materiality.ts`
  maps material conditions (`open-flags`, `signal-freshness`, `os-runner-health`,
  `scheduled-lane-health`, `budget-guardrail` for the monthly data-spend cap,
  `human-gates`, `active-changes`, `outcome-watches`, `rollback-failure`) to
  where each is rendered. Missing readings render as words ("never", "unknown",
  "no report owed"), never synthetic zeros.
- **Tabs divide multi-subject views.** `Tabs` renders 16 px semibold labels, an
  accent underline, keyboard navigation (`Arrow`, `Home`, `End`) and >=44 px
  targets, with each tab mapped to a stable URL.

### Where each fact is drawn in full

A fact is drawn in full by the chart, list or table that has its own axis or
rows. Every other page shows one figure or a count that opens that page. A
figure may carry a small strip of its own recent days.

| Fact | All products | One product | Other drawings, and the question each answers |
|---|---|---|---|
| Traffic | **Portfolio** | **Growth** | Home’s small line for each product, with no axis: which one is moving? It stays because the shape shows a change that the latest figure alone does not. **Overview** shows one figure. **Bot Detector** draws visits a day, split by who made them: what were these visits? |
| Automated visits | None. | **Bot Detector** | **Overview**’s line, with each day’s share: how much of the traffic is bots? The **People only** switch on **Growth**’s sessions chart: what is left without them? |
| Revenue | **Money** | **Money** tab | Home’s month so far, with its days: is this month normal? Portfolio shows yesterday’s revenue only. |
| Open alerts | **Alerts** | **Alerts** tab | Home’s **Problems** and **Overview**’s **Open alerts**, three rows each: what should I open first? **Overview** draws a product count while an alert about it is under a week old: how far is it from normal? |
| Page checks | **System health**, **Product health** | **Health** | None. |
| Source connections | **System health**, **Connections** | **Data sources** | **Integrations**: which service can I connect? Portfolio shows how many of a product’s sources are live. |
| Tasks | **Tasks** | **Tasks** tab | Home’s **Decisions** and the request on **Overview**: what waits for me? Portfolio’s **Delivery** shows counts. |

### Screen composition

- **Review each way in.** Read the page as a first-time visitor, someone
  following a direct link without seeing the introduction, and someone coming
  back after acting. For each path, list what the person has already seen,
  what they still need to know and what their choice would change.
- **Avoid instructions before context.** Introduce what a product does and
  what went wrong before asking for a decision. Show the relevant part of the
  product when its layout matters. A direct link to a task must make sense on
  its own. After a choice, show the outcome. Keep action labels direct.
- **Each message adds information.** State a conclusion once per screen; omit
  summaries or descriptions that paraphrase nearby numbers, labels or controls.
- **Annotate in place & disclose progressively.** Label values, events and
  outage/measurement bands on the chart; show three rows by default with
  in-place expansion and shared tooltips (`InfoTooltip`, `EvidencePopover`).
- **Short flows & responsive containers.** Controls sit on the current step;
  use Undo inside the Tower and preview-then-commit for deploys or spend.
  Components size via `@container` queries, use `tabular-nums` on aligned
  digits, respect `prefers-reduced-motion`, expose keyboard/ARIA controls on
  Radix primitives and `HeroChart`, mount toasts via `AppToaster`, and mount
  `PageSkeleton` / `RouteLoading` screen-reader status immediately while
  delaying skeleton blocks by 180 ms without placeholder digits.

## Surfaces, as built

`AppShell` renders **8 sidebar destinations** (`Home`, `Portfolio`, `Alerts`,
`Tasks`, `Workflows`, `Agents`, `System health`, `Integrations`), plus
**Settings** and **TV dashboard** (`/wall`), with Search (`⌘K`) and theme
toggle. The expandable Assets list below the main links shows up to 12 active
assets in stored order. **Money** (`/financials`) opens from the Portfolio tab and command
palette. Legacy routes (`/properties`, `/properties/:id`) and deep-link hashes
redirect intact.

- **Home & Portfolio:** Home opens with the most urgent problem or decision.
  The weekly review shows recent results and a draft order for new ideas.
  Home shows revenue when available, waiting decisions, open problems and
  `PortfolioRows`. “Recent activity” opens visitors, agent work and the 24-hour
  `EventTimeline`. The portfolio briefing opens from its operation page. When a workspace has one
  asset and it is listed in the Home and Sites list, Home renders `OneSiteLead`
  with overview numbers and a link to the asset; when that asset is hidden from
  the list, `OneSiteLead` is omitted. Portfolio compares displayed assets (those
  with the Home and Sites list switch enabled, via `PortfolioRows`) with
  URL-backed filters and sorting, while portfolio-wide money and visitor
  figures still include all assets; Money shows portfolio revenue − cost = net.
- **Alerts, Tasks & Agents:** Alerts draws the 7-day `EventTimeline` and an
  asset-grouped `NormalBand` board with `FinishLine`. Tasks embeds Ntasks
  (`@notice-cx/ntasks-ui`, Precise), with **File a task** rendering Markdown via
  `MarkdownText`. Agents tracks 7-day closes, 8-week `StackedWeeks`, and
  per-model counts without ranking models.
- **System health, Workflows, Integrations & Settings:** System health draws the
  loop `FlowGraph` and 7-day scheduled job status; Workflows shows analysis
  runs; Integrations manages encrypted credentials and connection tests;
  Settings arranges workspace configuration in a single column.
- **Product page** (`AssetTabs`) always shows **Overview**, **Growth**, **Money**,
  **Tasks**, **Results** and **Bot Detector**, which the built-in system does
  not have. **All sections** also lists **Health**, **Alerts**,
  **Data sources** and **Settings**, **Journeys** when the product has a journey,
  and **Search** when it has a search source or a tracked term.
  `HASH_TAB` routes `#timeline` to **Results** at `/activity`.
- **Bot Detector** (`BotDetectorTab`) opens with the current answer as its
  headline and one primary action, then the visits split into four figures and
  the daily chart. Each visit is in exactly one figure, as in the bar above
  them: the figures add up to all visits, and the sentence under the headline
  repeats them. Each percentage is the rounded share of its own figure, so the
  four need not add up to 100. “At least” is rounded down, with one decimal under
  10%: “5%” for almost 6% reads like a mistake. The page, **Overview** and the
  alert about bots share one function for it (`likelyBotPercent`). When Notice
  cannot tell for more than half of the visits, the headline or the sentence under
  it says so (`mostAreUnknown`). With too few finished visits or no whole day, the
  page says only that. From
  one visit in five the headline names the odd visits that Notice cannot tell,
  unless more than that look automated (`oddIsLarge`): “No clear bots found”
  would be good news there. A group that the detection calls larger than all known
  visitors together is named with its size at any part of the visits. A check that
  failed is its own state (`failed`), on the tab and on **Overview**, and never
  reads as “none”. The opening is about one period and one bot: the
  sentence, the small chart and the action name the same one. Every number in
  the opening and in the chart's notes counts the days that are shown
  (`tellNote`), so one bot never has more visits than all bots together; its
  other visits are in its row, and what other bots made on the same day is in
  the chart's note. One line under the sentence says whether it is
  over (`comingLine`): still coming, almost gone, stopped, too early to tell, or
  not known. “Almost gone” is a bot whose newest day has at least one visit and at most 5% of those
  of its largest day (`GONE_SHARE`, the same limit as for a fix that worked), and
  the line has both numbers. A newest day that Google Analytics cut short never
  counts as almost gone. On a phone the main button comes right under that
  line at full width, with what it does below it, so that it is on the first
  screen. The days that are not whole follow.
  The chart marks a day only when it stands out from the others. A bot that left
  and the result of a fix have their own sections. A number that is not known is
  written as “Not known”, and a day that is missing, cut short or still being
  counted is named.
- **The action on Bot Detector** says who the task is for, which bot it means,
  that nobody is blocked and that past numbers stay. A rule that covers only a
  part of a bot says how large the part is, in percent. When bots were found and no fix is
  offered, its place says in two sentences why there is none or which days it
  waits for, and leads to **Growth** with **People only** on. What speaks for
  the verdict is in the bot's row. A bot that has not come for three finished
  days gets no fix there (`isAway`): the action is about the visits since.
  “Nothing to do” is for a page without likely bots and without many odd
  visits. **These are real people** is in the row of every likely bot, outlined
  and never filled. An answered row stays in its place until the page is opened
  again, and is never behind a line such as “2 more” after that; the numbers and
  the opening follow the answer at once. An answer that the store refuses, because
  the newest report shows something else, is taken back. The page then loads that
  report, and the reason stays on the screen until the person closes it or answers
  again (`useBotAnswers`).
- **The text of “Fix this”** is for an agent that knows nothing of Notice. The
  browser, the system and the screen each have a line that says how code sees
  them, and a test that differs in nothing else (`bot-fix-rule.ts`). It asks for
  tests on a copy that send nothing to Google Analytics or any other counter, and for the task's ID
  before the change is published.
- **Unclear is not a small “bot”.** An unclear row says **Unclear**, with “maybe
  a bot” or “maybe people” beside it in the quiet text colour and no steps
  filled. Its sentence is split into **Could be a bot** and **Could be people**
  (`couldBeBot`, `couldBePeople`), both in the detection's words, and the section says that none
  of its visits is counted as a bot.
- **Text from visitors.** Page addresses and browser names are what visitors
  sent: they are plain text, never a link, and the task text leaves page
  addresses out. The two reports of Google Analytics count visits differently,
  so the tab draws its own daily chart and says once that it does not have to
  match **Growth**.
- **A changed view says so.** While **People only** is on, a line in the accent
  colour above the chart says how many visits are left out and how many stay in
  without being known. The chart keeps all visits as a mark beside each bar. The
  switch is kept in the address, so a link can open the chart with it on, and
  another tab turns it off.

## The Wall

`/wall` is a fixed-height, pure-black (`#000`) display with no layout-editing
controls (the layout is chosen on `/settings/tv-dashboard`). `WallCanvas` renders a saved
layout document or one of `WALL_PRESETS` in `scripts/wall-layout.mts`
(`DEFAULT_WALL_LAYOUT` "Portfolio overview", "Health and decisions", "Revenue
and visitors") inside `.wall-root`, scaling on landscape displays and stacking
via `stackOrder` on portrait or phone screens. `AttentionTicker` includes a
pause/resume button, and Wall items link to `/alerts`, `/health`,
`/assets/:id/sources`, `/tasks/<id>`, or asset pages alongside Home. Verify Wall
changes with `apps/tower/e2e/wall.spec.ts` and `pnpm tower:verify /wall`.

## Lexicon

Use plain English throughout. **Business** pages cover money, people,
outcome checks and verdicts. **Operational** pages such as **Alerts**,
**Tasks**, **Workflows** and **Results** describe alerts, changes and runs.
**Technical** pages cover providers, jobs, credentials and data freshness. Replace internal terms with plain UI nouns
(`bead` → `task`, `bd` → labelled command, `spoke` → `project`, `task hub` →
`the task database` or `Tasks`, `lane` → `data source` / `scheduled job` /
`write path`, `pulse` → `nightly report`, `asset #0` → `the System`, `poller` →
`the OS`, `knob` → `setting`, `register` → `the catalog`, `tile` → `widget`,
`Observe only` → `Monitor only`,
`Automation on` → `Automation enabled`), and use **Asset** / **Portfolio**
(*property* only for GA4/Search Console objects). Enforced by
`scripts/ui-lexicon.test.mjs` and `scripts/ui-noun.test.mjs`.
