import type { SalesBreakdown, StripeSnapshot } from '../packages/contract/src/stripe-report.mjs';
// Synthetic facts for the ordinary NoticeOS store: scenario choices, not
// estimates of real businesses.
import { createHash } from 'node:crypto';
import { generateDemoTaskFacts } from './demo-task-facts.mjs';
import type { CodebaseMeasureKey } from '../packages/contract/src/codebase-measures.js';
import { STRIPE_REVENUE_SOURCE } from '../packages/contract/src/revenue-sources.mjs';

// Changes to the seeded task history need a fresh demo generation.
export const SCENARIO_VERSION = 19;
/** The agents' model usage, booked against the OS as a provider's usage
 * export is: one estimated `inference` cost a month. A fictional provider. */
export const DEMO_INFERENCE_SOURCE = 'inference:synthetic-models';
/** Each site's and the OS's monthly operating bill: a fixed subscription the
 * demo declares in `config/recurring-costs.json` (`demoRecurringCosts` in
 * `demo-display.mts`) and files as `scripts/cost-import.mjs` files one
 * (`recurring:<id>`), so Money names each line by its declared label. */
export function demoRecurringCost(asset: Pick<DemoAsset, 'prefix' | 'name' | 'isOs'>): { id: string; label: string; source: `recurring:${string}` } {
  const id = asset.isOs ? 'app-servers' : `${asset.prefix}-hosting`;
  return { id, label: asset.isOs ? 'App servers' : `${asset.name} hosting`, source: `recurring:${id}` };
}
/** The usage cost of the agents' model calls in one month, in cents. */
export function demoInferenceCostMinor(seed: string, osAsset: string, month: string): number {
  return Math.round(4200 * (0.85 + draw(seed, `${osAsset}/${month}/inference`) * 0.3));
}
const DAY_MS = 86_400_000;
export interface DemoAsset { id: string; name: string; prefix: string; days: number; sessions: number | null; revenue: number | null; revenueFamily: 'subs' | 'licensing' | null; cost: number; event: string | null; isOs?: boolean;
  /** Ad income per 1,000 sessions, in cents, before season and weekday; only an ad-supported site has one. */
  adRpm?: number;
  /** Only observed, never acted on: the OS itself and a site still setting up. */
  senseOnly?: boolean; }
export interface DemoSite extends DemoAsset { createdAt: string; domain: string | null; status: string; }
/** `reportMissing` is a GA4 day the provider never answered; `pulseMissing`
 * a night the site's own report never arrived. Neither is a zero. */
export interface DemoDay { asset: string; date: string; sessions: number; age: number; pageViews: number; activeUsers: number; events: number; eventCount: number; clicks: number; impressions: number; ctr: number; position: number; reportMissing: boolean; pulseMissing: boolean; provisional: boolean; }
export interface DemoLedger { key: string; currency: string; note: string; asset: string; period: string; kind: 'revenue' | 'cost'; family: string; minor: number; state: 'estimated' | 'reconciled'; source: string | null; recordedAt: string; coverageStart?: string; coverageEnd?: string; coverageComplete?: boolean; supersedes?: string; }
/** One synthetic daily ad-network estimate, recorded once that day is reported. */
export interface DemoAdDay { asset: string; siteId: string; date: string; minor: number; recordedAt: string; }
/** One synthetic day of subscription income, as the subscriptions collector
 * records a completed day: the account's net sales on that UTC day. */
export interface DemoSubscriptionDay { asset: string; account: string; date: string; minor: number; recordedAt: string; }
/** Synthetic fixed monthly and annual plans, upgrades, churn and collection risk. */
export function demoStripeSnapshot(date: string, referenceDate: string): StripeSnapshot {
  const relative = Math.floor((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${referenceDate}T00:00:00Z`)) / DAY_MS);
  const progress = Math.max(0, relative + 120);
  const count = 72 + Math.floor(progress / 4);
  const customers = Array.from({ length: count }, (_, i) => ({
    ref: `cus_synthetic_${i}_${i % 11 === 0 ? Math.floor(progress / 35) : 0}`,
    mrrMinor: (i % 5 === 0 ? 12000 / 12 : 1900 + i % 4 * 1000) + (relative >= -21 && i % 9 === 0 ? 1000 : 0),
  }));
  return { version: 1, currency: 'USD', activeSubscriptions: count + 4, trials: 7 + progress % 5,
    pastDue: 3, canceling: 2 + progress % 3, unmeasuredSubscriptions: 0, customers };
}

/** Composition reconciles to the existing synthetic net income exactly. */
export function demoStripeSales(netMinor: number, date: string): SalesBreakdown {
  const day = Number(date.slice(-2));
  const refundsMinor = day % 9 === 0 ? 2900 : 0;
  const feesMinor = Math.max(0, Math.round(netMinor * 0.032) + 120);
  return { salesMinor: netMinor + refundsMinor + feesMinor, refundsMinor, feesMinor,
    payments: 3 + day % 5, refunds: refundsMinor > 0 ? 1 : 0 };
}

export interface DemoPulse { asset: string; date: string; generatedAt: string; capabilities: string[]; metrics: Record<string, { last24h: number; avg7d: number; total: number }>; }
export interface DemoInput { seed: string; cutoff: string; release: string; timeZone?: string; portfolio?: 'hosted'; }

/** Five sites with their own shapes: a steady subscription product, a
 * licensed tool, a recipe site growing into its season, an outdoor guide
 * sliding out of its season and a search slump, and a product weeks old. */
export const DEMO_ASSETS: readonly DemoAsset[] = Object.freeze([
  { id: 'lightbrief.example', name: 'Light Brief', prefix: 'lb', days: 400, sessions: 66000, revenue: 180000, revenueFamily: 'subs', cost: 26000, event: 'brief_exports' },
  { id: 'pinwell.example', name: 'Pinwell', prefix: 'pw', days: 400, sessions: 28000, revenue: 52000, revenueFamily: 'licensing', cost: 13000, event: 'source_saves' },
  { id: 'weeknightpantry.example', name: 'Weeknight Pantry', prefix: 'wp', days: 400, sessions: 150000, revenue: null, revenueFamily: null, cost: 9000, event: 'recipe_saves', adRpm: 2400 },
  { id: 'trailnotes.example', name: 'Trail Notes', prefix: 'tn', days: 400, sessions: null, revenue: null, revenueFamily: null, cost: 7000, event: 'route_downloads', adRpm: 2100 },
  { id: 'freshrows.example', name: 'Fresh Rows', prefix: 'fr', days: 24, sessions: null, revenue: null, revenueFamily: null, cost: 6000, event: 'completed_checks', senseOnly: true },
  { id: 'noticeos', name: 'Notice', prefix: 'no', days: 400, sessions: null, revenue: null, revenueFamily: null, cost: 21000, event: null, isOs: true, senseOnly: true },
]);

/** Shared by the public catalog, installation and the sample report builder. */
export const HOSTED_DEMO_ASSETS: readonly DemoAsset[] = Object.freeze(['tn', 'pw'].map(prefix => {
  const asset = DEMO_ASSETS.find(item => item.prefix === prefix && !item.isOs);
  if (!asset) throw new Error("Missing hosted demo product.");
  return asset;
}));

/** The outdoor guide's slide: search visibility lost over its last
 * `DEMO_SLIDE_DAYS` days, to `1 − DEMO_SLIDE_DEPTH` of its level, and the
 * redesign `DEMO_REDESIGN_AGE` days before the reference day cost a further
 * step. Scenario choices; the outcome check measures them like any change. */
export const DEMO_SLIDE_DAYS = 110;
export const DEMO_SLIDE_DEPTH = 0.3;
export const DEMO_REDESIGN_AGE = -36;
/** Light Brief's nightly report stops this many days before the reference
 * day; the simulator's recurring gaps continue the same cadence. */
export const DEMO_REPORT_GAP_DAYS = 2;

export function shiftDemoDay(day: string, offset: number) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + offset * DAY_MS).toISOString().slice(0, 10);
}

export function shiftDemoMonth(period: string, offset: number) {
  const [year, month] = period.split('-').map(Number);
  return new Date(Date.UTC(year!, month! - 1 + offset, 1)).toISOString().slice(0, 7);
}

/** Each site's demand by weekday, Sunday first: software is used on workdays,
 * recipes are cooked and trails walked at weekends. The simulator continues
 * the same shape. */
export function demoWeekShape(prefix: string): readonly number[] {
  return prefix === 'wp' ? [1.24, 0.98, 0.95, 0.96, 0.98, 0.9, 1.06]
    : prefix === 'tn' ? [1.34, 0.86, 0.84, 0.86, 0.9, 0.98, 1.42]
      : [0.82, 1.08, 1.08, 1.08, 1.08, 1.08, 0.82];
}

/** How a visit turns into pages, users, tracked actions and search results.
 * A content site: more pages a visit, more of it from search, higher in results. */
export function demoTrafficShape(prefix: string) {
  return prefix === 'wp'
    ? { pages: 2.2, pagesSpread: 0.4, activeUsers: 0.84, events: 0.035, clicks: 0.66, impressionsPerClick: 21, position: 4, positionSpread: 1.5 }
    : prefix === 'tn'
      ? { pages: 2.6, pagesSpread: 0.5, activeUsers: 0.86, events: 0.05, clicks: 0.7, impressionsPerClick: 24, position: 7, positionSpread: 2.5 }
      : { pages: 1.55, pagesSpread: 0.3, activeUsers: 0.79, events: 0.065, clicks: 0.57, impressionsPerClick: 18, position: 6, positionSpread: 2 };
}

/** A content site's year: demand is `1 + amplitude × cos(angle)`, peaking on
 * day `peakDay` — recipes in late November, trails in mid-July. The
 * simulator continues with the gentler `continuing` amplitude. */
export function demoSeason(prefix: string): { peakDay: number; amplitude: number; continuing: number } | null {
  return prefix === 'wp' ? { peakDay: 328, amplitude: 0.22, continuing: 0.22 }
    : prefix === 'tn' ? { peakDay: 196, amplitude: 0.3, continuing: 0.12 } : null;
}
export function demoSeasonAngle(date: string, peakDay: number): number {
  const dayOfYear = (Date.parse(`${date}T00:00:00Z`) - Date.UTC(Number(date.slice(0, 4)), 0, 1)) / DAY_MS;
  return 2 * Math.PI * (dayOfYear - peakDay) / 365.25;
}

/** The outdoor guide's level at `age` days from the reference day, before
 * season and noise: the slide, then the redesign's step. */
export function demoSlide(age: number): number {
  const slid = age < -DEMO_SLIDE_DAYS ? 1 : 1 - DEMO_SLIDE_DEPTH * ((age + DEMO_SLIDE_DAYS) / DEMO_SLIDE_DAYS) ** 1.2;
  return slid * (age >= DEMO_REDESIGN_AGE ? 0.93 : 1);
}

/** The ad network's site identity for a fictional ad-supported site. */
export function demoAdSiteId(asset: Pick<DemoAsset, 'prefix'>): string {
  return `demo-${asset.prefix}`;
}

/** The sites that read Bing as well as Google: the two content sites. */
const BING_SITES: readonly string[] = ['wp', 'tn'];
/** Bing's share of a content site's search clicks and impressions. */
export const DEMO_BING_SHARE = 0.09;

/** Each site's properties as its synthetic sources name them: a GA4
 * property id, a Search Console domain property and, for a content site, a
 * Bing site. Signal runs and the saved register use the same references. */
export function demoProperties(asset: Pick<DemoAsset, 'id' | 'prefix'>): { ga4: string; gsc: string; bing: string | null } {
  const index = DEMO_ASSETS.findIndex(entry => entry.prefix === asset.prefix);
  if (index < 0) throw new Error('Demo assets need a declared asset.');
  return { ga4: String(381204401 + index), gsc: `sc-domain:${asset.id}`, bing: BING_SITES.includes(asset.prefix) ? `https://${asset.id}/` : null };
}

/** Ad income per 1,000 sessions by month: an autumn ramp to a December peak and
 * a January trough, as ad markets move. Invented scenario values. */
const AD_SEASON = [0.78, 0.84, 0.9, 0.94, 0.97, 0.98, 0.95, 0.97, 1.02, 1.12, 1.3, 1.45] as const;

/** One day's synthetic ad estimate in cents. Ad income follows visits; the
 * subscription and licensing income above never does. */
export function demoAdRevenueMinor(seed: string, asset: Pick<DemoAsset, 'id' | 'adRpm'>, date: string, sessions: number): number {
  if (!asset.adRpm || !Number.isSafeInteger(sessions) || sessions < 0) throw new Error('Ad revenue needs an ad-supported asset and its sessions.');
  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
  const noise = 0.94 + draw(seed, `${asset.id}/${date}/rpm`) * 0.12;
  return Math.round(sessions * asset.adRpm * AD_SEASON[Number(date.slice(5, 7)) - 1]! * (weekday === 0 || weekday === 6 ? 0.93 : 1.02) * noise / 1000);
}

/** A month of ad estimates is paid on the sixth of the second month after it,
 * close to but rarely exactly the estimates' sum. */
export function demoAdPayment(seed: string, asset: Pick<DemoAsset, 'id'>, month: string, dailyMinor: readonly number[]): { minor: number; paidOn: string } {
  const sum = dailyMinor.reduce((a, b) => a + b, 0);
  return { minor: Math.round(sum * (0.985 + draw(seed, `${asset.id}/${month}/payment`) * 0.03)), paidOn: `${shiftDemoMonth(month, 2)}-06` };
}

/** The account a subscription site's daily income is read from. Fictional. */
export function demoSubscriptionAccount(asset: Pick<DemoAsset, 'prefix'>): string {
  return `acct_demo_${asset.prefix}`;
}

/** One day's synthetic subscription income in cents: the month's income spread
 * over its days with a little daily noise, independent of traffic. */
export function demoSubscriptionMinor(seed: string, asset: Pick<DemoAsset, 'id' | 'revenue'>, date: string): number {
  if (asset.revenue === null) throw new Error('Subscription income needs an asset that earns it.');
  const monthDays = new Date(Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)), 0)).getUTCDate();
  return Math.round(asset.revenue / monthDays * (0.9 + draw(seed, `${asset.id}/${date}/income`) * 0.2));
}

/** The last complete day of subscription income by `instant`: a UTC day is
 * complete from 01:00 UTC the next day, as the source's vocabulary row says. */
export function demoSubscriptionReportedThrough(instant: string): string {
  const day = instant.slice(0, 10);
  return shiftDemoDay(day, instant >= `${day}T01:00:00.000Z` ? -1 : -2);
}

/** The last day an ad network has reported by `instant`: yesterday once the
 * morning report is in (14:10 UTC is after it in every season), otherwise the
 * day before. */
export function demoAdReportedThrough(instant: string): string {
  const day = instant.slice(0, 10);
  return shiftDemoDay(day, instant >= `${day}T14:10:00.000Z` ? -1 : -2);
}

function clockDay(cutoff: string, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(cutoff));
  const values = Object.fromEntries(parts.map(p => [p.type, p.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

/** Independent keyed draws: adding a metric cannot move another series. */
function draw(seed: string, key: string) {
  return createHash('sha256').update(`${seed}\0${key}`).digest().readUInt32BE(0) / 2 ** 32;
}

/** Whether the release's alert rule calls a day's count a drop: less than a 1%
 * chance, by Poisson, at the average of the same weekday in the four weeks before. */
function raisesDropAlert(count: number, sameWeekdays: number[]) {
  const usual = sameWeekdays.reduce((sum, n) => sum + n, 0) / sameWeekdays.length;
  let chance = Math.exp(-usual), total = chance;
  for (let n = 1; n <= count; n++) total += chance *= usual / n;
  return total < 0.01;
}

/** Largest remainders allocate an integer total without losing a cent/count. */
function allocate(total: number, weights: number[]) {
  const sum = weights.reduce((a, b) => a + b, 0);
  const exact = weights.map(weight => weight * total / sum);
  const result = exact.map(Math.floor);
  const order = exact.map((value, i) => ({ i, remainder: value - result[i]! })).sort((a, b) => b.remainder - a.remainder || a.i - b.i);
  for (let n = total - result.reduce((a, b) => a + b, 0), i = 0; i < n; i++) result[order[i]!.i] = result[order[i]!.i]! + 1;
  return result;
}

/** A codebase measure's key, as the contract's `CODEBASE_MEASURES` names it. */
export type DemoCodebaseMeasure = CodebaseMeasureKey;
export type DemoCodebaseUnused = { kind: 'file'; path: string } | { kind: 'export'; path: string; name: string } | { kind: 'dependency'; name: string };
/** One codebase report envelope, in the shape `POST /api/codebase-report` accepts. */
export interface DemoCodebaseEnvelope {
  asset: string;
  generatedAt: string;
  repository: { remote: string; ref: string; commit: string; committedAt: string };
  paths?: string[];
  tools: { scc: string; jscpd: string; lizard: string };
  /** Every key optional: an absent measure is unmeasured, never 0. */
  measures: Partial<Record<DemoCodebaseMeasure, number>>;
  /** Why each absent measure is absent, in the measurement engine's words. */
  unmeasured?: Partial<Record<DemoCodebaseMeasure, string>>;
  byLanguage: { language: string; files: number; code_lines: number }[];
  findings: {
    duplicates: { lines: number; files: { path: string; startLine: number }[] }[];
    complexFunctions: { path: string; name: string; line: number; complexity: number; length: number }[];
    unused: DemoCodebaseUnused[];
    largestFiles: { path: string; code_lines: number }[];
  };
}
/** When a site's codebase report was measured: its UTC report date and when the store received it. */
export interface DemoCodebaseRun { asset: string; date: string; receivedAt: string; }
/** A stored codebase report: its run and the envelope it sent. */
export interface DemoCodebaseReport extends DemoCodebaseRun { envelope: DemoCodebaseEnvelope; }
/** Pinwell's library swap left the old libraries' wrapper files unused from
 * `DEMO_LIBRARY_SWAP_AGE` until the cleanup deploy `DEMO_DEPENDENCY_CLEANUP_AGE`
 * days from the reference day. */
export const DEMO_LIBRARY_SWAP_AGE = -152;
export const DEMO_DEPENDENCY_CLEANUP_AGE = -122;
/** Weeknight Pantry's code grows 45% over its last `DEMO_CODE_SURGE_DAYS`
 * days before the reference day, most of it copied components. */
export const DEMO_CODE_SURGE_DAYS = 60;
/** The jscpd release before this many days from the reference day was older;
 * the envelope's tools record the change. */
const JSCPD_UPGRADE_AGE = -120;
/** The measurement engine's reasons for an absent measure
 * (`REASONS` in deploy/codebase-report/measure.mjs), quoted as it sends them. */
const UNMEASURED = Object.freeze({
  deadCodeLanguages: 'Unused code is checked in JavaScript, TypeScript and Python only.',
  unusedDependencies: 'Unused packages are not measured yet.',
  noManifest: 'No package list (package.json, requirements.txt, go.mod or Cargo.toml) was found.',
});

/** How each site's codebase is built: its repository, its language mix, and
 * the files its findings name, most important first. A finding with a `from`
 * age exists only from that day on. Invented paths, never real projects. */
interface CodebaseProfile {
  repo: string; paths?: string[]; languages: readonly (readonly [string, number])[];
  fileLines: number; functionLines: number; commentShare: number; blockLines: number; touchedPerCommit: number;
  duplicates: readonly (readonly [files: readonly string[], lines: number, from?: number])[];
  complex: readonly (readonly [path: string, name: string, from?: number])[];
  unusedFiles: readonly (readonly [path: string, from?: number])[];
  unusedExports: readonly (readonly [path: string, name: string])[];
  largest: readonly (readonly [path: string, share: number, from?: number])[];
}
// The redesign shipped in the afternoon, after that day's measurement ran.
const REDESIGN = DEMO_REDESIGN_AGE, REDESIGNED = DEMO_REDESIGN_AGE + 1, SURGE = -DEMO_CODE_SURGE_DAYS, SWAP = DEMO_LIBRARY_SWAP_AGE;
const CODEBASE_PROFILES: Readonly<Record<string, CodebaseProfile>> = {
  lb: { repo: 'lightbrief/app', languages: [['Ruby', 0.7], ['HTML', 0.16], ['CSS', 0.08], ['YAML', 0.06]],
    fileLines: 88, functionLines: 11, commentShare: 0.09, blockLines: 34, touchedPerCommit: 2.6,
    duplicates: [[['app/services/exports/pdf_renderer.rb', 'app/services/exports/docx_renderer.rb'], 46], [['app/views/briefs/_export_header.html.erb', 'app/views/templates/_export_header.html.erb'], 38],
      [['app/controllers/briefs_controller.rb', 'app/controllers/templates_controller.rb'], 31], [['app/views/briefs/_editor.html.erb', 'app/views/templates/_editor.html.erb'], 28],
      [['app/mailers/subscription_mailer.rb', 'app/mailers/trial_mailer.rb'], 22], [['app/models/brief.rb', 'app/models/template.rb'], 19]],
    complex: [['app/services/exports/pdf_renderer.rb', 'render_sections'], ['app/models/subscription.rb', 'renewal_state'], ['app/services/briefs/importer.rb', 'parse_outline'],
      ['app/controllers/briefs_controller.rb', 'update'], ['app/services/exports/docx_renderer.rb', 'layout_table'], ['lib/brief_markdown.rb', 'to_blocks'],
      ['app/models/brief.rb', 'sync_sections'], ['app/services/billing/proration.rb', 'amount_for'], ['app/jobs/export_job.rb', 'perform'], ['app/helpers/brief_helper.rb', 'section_badge'],
      ['app/services/briefs/sharing.rb', 'permitted_viewers'], ['app/models/workspace.rb', 'seat_limit']],
    unusedFiles: [], unusedExports: [],
    largest: [['app/services/exports/pdf_renderer.rb', 0.031], ['app/models/brief.rb', 0.024], ['app/controllers/briefs_controller.rb', 0.019], ['app/views/briefs/show.html.erb', 0.017],
      ['app/services/briefs/importer.rb', 0.015], ['lib/brief_markdown.rb', 0.013], ['app/models/subscription.rb', 0.012], ['app/assets/stylesheets/briefs.css', 0.011], ['app/services/exports/docx_renderer.rb', 0.01], ['config/routes.rb', 0.006]] },
  pw: { repo: 'pinwell/pinwell', paths: ['app', 'desktop'], languages: [['TypeScript', 0.52], ['Svelte', 0.26], ['Rust', 0.12], ['CSS', 0.07], ['HTML', 0.03]],
    fileLines: 96, functionLines: 17, commentShare: 0.11, blockLines: 40, touchedPerCommit: 2.6,
    duplicates: [[['app/src/lib/citations/apa.ts', 'app/src/lib/citations/mla.ts', 'app/src/lib/citations/chicago.ts'], 52], [['app/src/lib/sources/SourceCard.svelte', 'app/src/lib/collections/CollectionCard.svelte'], 44],
      [['app/src/lib/api/sources.ts', 'app/src/lib/api/collections.ts'], 37], [['app/src/routes/sources/+page.svelte', 'app/src/routes/collections/+page.svelte'], 33],
      [['desktop/src/commands/export.rs', 'desktop/src/commands/backup.rs'], 29], [['app/src/lib/clipper/readability.ts', 'app/src/lib/clipper/metadata.ts'], 24]],
    complex: [['app/src/lib/clipper/readability.ts', 'extractMainContent'], ['app/src/lib/citations/format.ts', 'formatCitation'], ['app/src/lib/sync/merge.ts', 'mergeCollections'],
      ['desktop/src/commands/import.rs', 'import_bookmarks'], ['app/src/lib/search/query.ts', 'parseQuery'], ['app/src/lib/licence/check.ts', 'validateLicence'],
      ['app/src/lib/clipper/metadata.ts', 'readMetaTags'], ['app/src/routes/sources/[id]/+page.ts', 'load'], ['app/src/lib/sources/dedupe.ts', 'findDuplicateSource'],
      ['desktop/src/sync/conflict.rs', 'resolve_conflict'], ['app/src/lib/collections/sort.ts', 'compareSources'], ['app/src/lib/api/client.ts', 'request'],
      ['app/src/lib/export/bibtex.ts', 'toBibtex'], ['desktop/src/storage/migrate.rs', 'migrate_store'], ['app/src/lib/clipper/pdf.ts', 'readPdfOutline'],
      ['app/src/lib/sync/queue.ts', 'flushPending'], ['app/src/routes/settings/+page.svelte', 'saveSettings'], ['desktop/src/updater.rs', 'check_for_update']],
    // The library swap left the old libraries' wrappers behind until the cleanup.
    unusedFiles: [['app/src/lib/legacy/tooltip.ts'], ['app/src/routes/settings/old-sync/+page.svelte'], ['app/src/lib/dates/moment-format.ts', SWAP], ['app/src/lib/api/axios-client.ts', SWAP],
      ['app/src/lib/api/axios-retry.ts', SWAP], ['app/src/lib/legacy/popover.ts', SWAP], ['app/src/lib/legacy/tippy-actions.ts', SWAP], ['app/src/lib/dates/moment-locale.ts', SWAP],
      ['app/src/lib/api/interceptors.ts', SWAP], ['app/src/lib/dates/timezone.ts', SWAP], ['app/src/lib/legacy/debounce.ts', SWAP], ['app/src/lib/legacy/throttle.ts', SWAP]],
    unusedExports: [['app/src/lib/sources/dedupe.ts', 'normalizeTitle'], ['app/src/lib/api/client.ts', 'retryDelay'], ['app/src/lib/citations/format.ts', 'formatAuthorList'], ['app/src/lib/search/query.ts', 'tokenize'],
      ['app/src/lib/collections/sort.ts', 'byCreated'], ['app/src/lib/clipper/metadata.ts', 'readOpenGraph'], ['app/src/lib/export/bibtex.ts', 'escapeBibtex'], ['app/src/lib/licence/check.ts', 'licenceGraceDays'],
      ['app/src/lib/sync/queue.ts', 'MAX_BATCH'], ['app/src/lib/clipper/pdf.ts', 'pageLabel'], ['app/src/lib/dates/format.ts', 'relativeDay'], ['app/src/lib/api/sources.ts', 'sourceUrl']],
    largest: [['app/src/lib/clipper/readability.ts', 0.034], ['app/src/routes/sources/+page.svelte', 0.026], ['desktop/src/commands/import.rs', 0.022], ['app/src/lib/sync/merge.ts', 0.019],
      ['app/src/lib/citations/format.ts', 0.017], ['app/src/routes/sources/[id]/+page.svelte', 0.015], ['app/src/lib/search/query.ts', 0.013], ['desktop/src/sync/conflict.rs', 0.012], ['app/src/app.css', 0.011], ['app/src/lib/api/client.ts', 0.009]] },
  wp: { repo: 'weeknightpantry/site', languages: [['TSX', 0.44], ['TypeScript', 0.3], ['CSS', 0.14], ['Markdown', 0.08], ['JavaScript', 0.04]],
    fileLines: 104, functionLines: 21, commentShare: 0.07, blockLines: 44, touchedPerCommit: 2.8,
    duplicates: [[['app/recipes/[slug]/RecipeCard.tsx', 'app/collections/[slug]/RecipeCard.tsx', 'app/search/RecipeCard.tsx', 'app/meal-plans/[week]/RecipeCard.tsx'], 186, SURGE + 4],
      [['components/nutrition/NutritionPanel.tsx', 'app/recipes/[slug]/NutritionFacts.tsx', 'app/meal-plans/[week]/NutritionSummary.tsx'], 142, SURGE + 11],
      [['lib/nutrition/calculate.ts', 'app/meal-plans/[week]/nutrition.ts', 'app/api/nutrition/route.ts'], 118, SURGE + 18],
      [['app/recipes/[slug]/IngredientList.tsx', 'app/meal-plans/[week]/IngredientList.tsx'], 96, SURGE + 25],
      [['app/collections/[slug]/RecipeGrid.tsx', 'app/search/RecipeGrid.tsx', 'app/cuisines/[cuisine]/RecipeGrid.tsx'], 88, SURGE + 32],
      [['app/recipes/[slug]/page.tsx', 'app/meal-plans/[week]/[day]/page.tsx'], 74, SURGE + 39],
      [['app/recipes/[slug]/ShoppingListButton.tsx', 'app/meal-plans/[week]/ShoppingListButton.tsx'], 61, SURGE + 46],
      [['app/cuisines/[cuisine]/page.tsx', 'app/collections/[slug]/page.tsx'], 57, SURGE + 53],
      [['lib/units/convert.ts', 'lib/units/scale.ts'], 41], [['app/api/saves/route.ts', 'app/api/collections/route.ts'], 36],
      [['components/layout/Header.tsx', 'components/layout/MobileHeader.tsx'], 32], [['styles/recipe.module.css', 'styles/collection.module.css'], 27],
      [['app/recipes/[slug]/StarRating.tsx', 'app/search/StarRating.tsx'], 48, SURGE + 57]],
    complex: [['lib/nutrition/calculate.ts', 'calculateNutrition'], ['app/recipes/[slug]/page.tsx', 'RecipePage'], ['lib/units/scale.ts', 'scaleIngredient'],
      ['app/meal-plans/[week]/planner.ts', 'buildWeekPlan', SURGE + 9], ['app/recipes/[slug]/RecipeCard.tsx', 'RecipeCard', SURGE + 16], ['app/search/search.ts', 'rankRecipes'],
      ['app/collections/[slug]/RecipeCard.tsx', 'RecipeCard', SURGE + 23], ['app/meal-plans/[week]/NutritionSummary.tsx', 'NutritionSummary', SURGE + 30],
      ['lib/recipes/parse-ingredients.ts', 'parseIngredientLine'], ['app/api/saves/route.ts', 'POST'], ['lib/seo/recipe-schema.ts', 'recipeJsonLd'],
      ['app/search/RecipeCard.tsx', 'RecipeCard', SURGE + 37], ['app/meal-plans/[week]/RecipeCard.tsx', 'RecipeCard', SURGE + 44], ['lib/units/convert.ts', 'toMetric'],
      ['app/api/nutrition/route.ts', 'GET', SURGE + 51], ['components/print/PrintCard.tsx', 'PrintCard'], ['lib/search/facets.ts', 'buildFacets'],
      ['app/collections/[slug]/page.tsx', 'CollectionPage'], ['lib/images/srcset.ts', 'recipeSrcSet'], ['app/sitemap.ts', 'sitemap'], ['lib/recipes/timers.ts', 'parseDuration']],
    unusedFiles: [['app/recipes/[slug]/RecipeCardOld.tsx'], ['components/legacy/Rating.tsx'], ['app/beta/page.tsx'], ['lib/analytics/old-events.ts'], ['components/nutrition/MacroDonut.tsx', SURGE]],
    unusedExports: [['lib/units/convert.ts', 'toImperial'], ['lib/nutrition/calculate.ts', 'roundMacro'], ['components/nutrition/NutritionPanel.tsx', 'NutritionRow'], ['lib/search/facets.ts', 'facetLabel'],
      ['app/recipes/[slug]/RecipeCard.tsx', 'RecipeCardSkeleton'], ['app/collections/[slug]/RecipeCard.tsx', 'RecipeCardSkeleton'], ['app/search/RecipeCard.tsx', 'formatMinutes'],
      ['lib/recipes/parse-ingredients.ts', 'FRACTIONS'], ['app/meal-plans/[week]/nutrition.ts', 'dailyTotals'], ['lib/seo/recipe-schema.ts', 'nutritionJsonLd'], ['lib/images/srcset.ts', 'blurData'], ['app/meal-plans/[week]/planner.ts', 'shuffleWeek']],
    largest: [['lib/nutrition/calculate.ts', 0.024], ['app/recipes/[slug]/page.tsx', 0.021], ['app/meal-plans/[week]/planner.ts', 0.018], ['app/recipes/[slug]/RecipeCard.tsx', 0.015],
      ['app/collections/[slug]/RecipeCard.tsx', 0.014], ['app/search/RecipeCard.tsx', 0.014], ['app/meal-plans/[week]/NutritionSummary.tsx', 0.013], ['styles/globals.css', 0.012], ['app/search/search.ts', 0.011], ['lib/units/convert.ts', 0.009]] },
  tn: { repo: 'trailnotes/site', languages: [['Astro', 0.42], ['TypeScript', 0.28], ['TSX', 0.12], ['CSS', 0.12], ['JavaScript', 0.06]],
    fileLines: 82, functionLines: 16, commentShare: 0.08, blockLines: 36, touchedPerCommit: 2.5,
    duplicates: [[['src/layouts/TrailPage.astro', 'src/components/legacy/TrailPageV1.tsx'], 128, REDESIGNED], [['src/components/trail/ElevationChart.tsx', 'src/components/legacy/ElevationChartOld.tsx'], 96, REDESIGNED],
      [['src/components/TrailCard.astro', 'src/components/RouteCard.astro'], 44], [['src/pages/trails/[slug].astro', 'src/pages/routes/[slug].astro'], 39],
      [['src/components/trail/ConditionsPanel.tsx', 'src/components/legacy/Conditions.tsx'], 71, REDESIGNED], [['src/lib/gpx/parse.ts', 'src/lib/gpx/simplify.ts'], 27], [['src/styles/trail.css', 'src/styles/legacy/trail.css'], 58, REDESIGNED]],
    complex: [['src/components/trail/TrailMap.ts', 'renderElevationProfile', REDESIGNED], ['src/lib/gpx/parse.ts', 'parseTrackPoints'], ['src/components/trail/TrailMap.ts', 'fitBoundsToRoute', REDESIGNED],
      ['src/lib/difficulty.ts', 'gradeTrail'], ['src/lib/conditions/merge.ts', 'mergeConditionReports', REDESIGNED], ['src/lib/gpx/simplify.ts', 'simplifyTrack'],
      ['src/components/trail/ElevationChart.tsx', 'ElevationChart', REDESIGNED], ['src/lib/search/filter.ts', 'filterTrails'], ['src/components/trail/ConditionsPanel.tsx', 'ConditionsPanel', REDESIGNED],
      ['src/lib/parking.ts', 'parkingSummary'], ['src/components/trail/PhotoGallery.tsx', 'PhotoGallery', REDESIGNED], ['src/lib/seasons.ts', 'bestMonths'],
      ['src/components/trail/RouteSteps.tsx', 'RouteSteps', REDESIGNED], ['src/lib/weather.ts', 'forecastWindow'], ['src/components/trail/TrailMap.ts', 'drawWaypoints', REDESIGNED],
      ['src/lib/gpx/stats.ts', 'elevationGain'], ['src/pages/api/conditions.ts', 'GET', REDESIGNED], ['src/components/legacy/TrailPageV1.tsx', 'TrailPageV1', REDESIGNED], ['src/lib/gpx/split.ts', 'splitSegments'],
      ['src/lib/units.ts', 'formatDistance'], ['src/components/trail/ShareSheet.tsx', 'ShareSheet', REDESIGNED]],
    unusedFiles: [['src/pages/draft-gear.astro'], ['src/lib/old-weather.ts'], ['src/components/legacy/TrailPageV1.tsx', REDESIGNED], ['src/components/legacy/RoutePageV1.tsx', REDESIGNED], ['src/components/legacy/ElevationChartOld.tsx', REDESIGNED],
      ['src/components/legacy/Conditions.tsx', REDESIGNED], ['src/components/legacy/TrailHeader.tsx', REDESIGNED], ['src/components/legacy/PhotoStrip.tsx', REDESIGNED], ['src/components/legacy/ParkingNotes.tsx', REDESIGNED],
      ['src/components/legacy/MapEmbed.tsx', REDESIGNED], ['src/styles/legacy/trail.css', REDESIGNED], ['src/styles/legacy/route.css', REDESIGNED], ['src/components/legacy/DifficultyBadge.tsx', REDESIGNED],
      ['src/components/legacy/WeatherBox.tsx', REDESIGNED], ['src/components/legacy/ShareBar.tsx', REDESIGNED], ['src/components/legacy/Breadcrumbs.tsx', REDESIGNED], ['src/lib/legacy/map-tiles.ts', REDESIGNED], ['src/lib/legacy/elevation.ts', REDESIGNED]],
    unusedExports: [['src/lib/gpx/parse.ts', 'readExtensions'], ['src/lib/difficulty.ts', 'GRADE_LABELS'], ['src/lib/units.ts', 'toFeet'], ['src/lib/seasons.ts', 'monthName'], ['src/lib/weather.ts', 'windChill'],
      ['src/components/trail/TrailMap.ts', 'tileUrl'], ['src/lib/conditions/merge.ts', 'staleAfterDays'], ['src/lib/parking.ts', 'formatFee'], ['src/lib/gpx/stats.ts', 'paceMinutes'],
      ['src/components/trail/RouteSteps.tsx', 'stepIcon'], ['src/lib/search/filter.ts', 'byRegion'], ['src/pages/api/conditions.ts', 'CACHE_SECONDS']],
    largest: [['src/components/trail/TrailMap.ts', 0.028], ['src/layouts/TrailPage.astro', 0.022], ['src/components/legacy/TrailPageV1.tsx', 0.019, REDESIGNED], ['src/lib/gpx/parse.ts', 0.016],
      ['src/styles/trail.css', 0.015], ['src/components/trail/ElevationChart.tsx', 0.013], ['src/styles/legacy/trail.css', 0.012, REDESIGNED], ['src/pages/trails/[slug].astro', 0.011], ['src/lib/conditions/merge.ts', 0.01], ['src/lib/difficulty.ts', 0.008]] },
  // Shaped on this repository's own measurement (deploy/codebase-report/sample).
  no: { repo: 'noticeos/noticeos', languages: [['TypeScript', 0.763], ['JavaScript', 0.184], ['HTML', 0.017], ['JSON', 0.013], ['SQL', 0.01], ['CSS', 0.005], ['YAML', 0.004], ['Shell', 0.003]],
    fileLines: 176, functionLines: 14.2, commentShare: 0.2, blockLines: 10.4, touchedPerCommit: 6.9,
    duplicates: [[['apps/tower/src/routes/asset-detail/OverviewTab.tsx', 'apps/tower/src/routes/portfolio/PortfolioOverview.tsx'], 41], [['workers/ingest/src/routes/pulse.ts', 'workers/ingest/src/routes/revenue.ts'], 36],
      [['scripts/stack-start.mts', 'scripts/stack-restart.mts'], 33], [['apps/tower/worker/flag-records.ts', 'apps/tower/worker/task-records.ts'], 29],
      [['packages/contract/src/ga4-realtime.ts', 'packages/contract/src/posthog.ts'], 26], [['scripts/backup-run.mts', 'scripts/restore-run.mts'], 24], [['apps/tower/src/components/StatTile.tsx', 'apps/tower/src/components/KpiStrip.tsx'], 21]],
    complex: [['workers/ingest/src/db.ts', 'ingestPulseEnvelope'], ['packages/contract/src/rules.ts', 'evaluatePulse'], ['scripts/stack-control.mts', 'planUpdate'],
      ['workers/ingest/src/watch-windows.ts', 'evaluateWindow'], ['apps/tower/worker/read-model.ts', 'assetDetail'], ['scripts/hosted-task-operations.mts', 'applyOperation'],
      ['workers/ingest/src/notifier.ts', 'composeDigest'], ['packages/contract/src/schema.ts', 'parseReport'], ['scripts/schema-check.mts', 'compareSchema'],
      ['apps/tower/src/routes/tasks/TaskBoard.tsx', 'TaskBoard'], ['workers/ingest/src/signal-store.ts', 'recordSignalSuccess'], ['scripts/backup-run.mts', 'runBackup'],
      ['workers/ingest/src/mediavine.ts', 'persistReport'], ['apps/tower/worker/flag-records.ts', 'parseRuleInputs'], ['scripts/scheduled-jobs.mts', 'nextOccurrence'],
      ['packages/contract/src/ledger-coverage.mts', 'coverageGaps'], ['apps/tower/src/routes/asset-detail/OverviewTab.tsx', 'OverviewTab'], ['workers/ingest/src/hygiene.ts', 'runUptimeChecks'],
      ['scripts/hosted-job-runner.mts', 'runStep'], ['apps/tower/worker/wall.ts', 'wallSnapshot']],
    unusedFiles: [['scripts/legacy/convert-d1.mts'], ['apps/tower/src/components/legacy/OldSparkline.tsx'], ['workers/ingest/src/legacy/pulse-v1.ts'], ['packages/contract/src/legacy/flags-v1.ts'], ['apps/tower/src/routes/dev/Scratch.tsx'],
      ['scripts/legacy/import-d1.mts'], ['apps/tower/src/components/legacy/OldKpi.tsx'], ['workers/ingest/src/legacy/signals-v1.ts'], ['apps/tower/shared/legacy/asset-v1.ts']],
    unusedExports: [['packages/contract/src/money.ts', 'formatCents'], ['workers/ingest/src/db.ts', 'PULSE_LIMIT'], ['apps/tower/worker/read-model.ts', 'assetSummary'], ['scripts/stack-control.mts', 'composeArgs'],
      ['packages/contract/src/poisson.ts', 'logFactorial'], ['apps/tower/src/lib/format.ts', 'formatPercentDelta'], ['workers/ingest/src/notifier.ts', 'channelLabel'], ['scripts/backup-run.mts', 'BACKUP_PREFIX'],
      ['packages/contract/src/schema.ts', 'MetricShape'], ['apps/tower/worker/wall.ts', 'WALL_ROWS'], ['scripts/scheduled-jobs.mts', 'jobLabel'], ['workers/ingest/src/hygiene.ts', 'HOME_TIMEOUT_MS'],
      ['apps/tower/src/lib/format.ts', 'formatBytes'], ['apps/tower/worker/flag-records.ts', 'FLAG_COLUMNS'], ['workers/ingest/src/watch-windows.ts', 'windowLabel'], ['scripts/stack-control.mts', 'STACK_SERVICES'],
      ['packages/contract/src/rules.ts', 'RULE_VERSION'], ['apps/tower/src/routes/tasks/TaskBoard.tsx', 'columnTitle'], ['workers/ingest/src/signal-store.ts', 'seriesKey'], ['scripts/hosted-job-runner.mts', 'STEP_TIMEOUT_MS'],
      ['apps/tower/worker/wall.ts', 'wallTheme'], ['packages/contract/src/ledger-coverage.mts', 'monthDays'], ['workers/ingest/src/mediavine.ts', 'reportWindow'], ['apps/tower/src/lib/format.ts', 'formatHours'],
      ['scripts/backup-run.mts', 'backupLabel'], ['workers/ingest/src/notifier.ts', 'digestTitle'], ['apps/tower/worker/read-model.ts', 'portfolioTotals'], ['packages/contract/src/schema.ts', 'FlagShape']],
    largest: [['workers/ingest/src/db.ts', 0.019], ['packages/contract/src/rules.ts', 0.014], ['apps/tower/worker/read-model.ts', 0.013], ['scripts/stack-control.mts', 0.012],
      ['apps/tower/src/routes/tasks/TaskBoard.tsx', 0.01], ['workers/ingest/src/watch-windows.ts', 0.009], ['scripts/hosted-task-operations.mts', 0.009], ['apps/tower/src/index.css', 0.008], ['db/postgres/migrations/0001_baseline.sql', 0.008], ['workers/ingest/src/notifier.ts', 0.007]] },
};

/** One codebase's headline numbers at `age` days from the reference day: the
 * story each site's reports follow before the cutoff and continue after it.
 * `noise` is the report's own keyed draw. */
interface CodebaseCore {
  lines: number; repeated: number; complex: number; maxComplexity: number; meanComplexity: number; testRatio: number;
  unusedFiles?: number; unusedExports?: number; dependencies?: number; commits: number; large: number;
}
const round1 = (value: number) => Math.round(value * 10) / 10;
const round2 = (value: number) => Math.round(value * 100) / 100;
function codebaseCore(prefix: string, age: number, noise: (key: string) => number): CodebaseCore {
  const jitter = (key: string, spread: number) => (noise(key) - 0.5) * spread;
  const t = age + 400;
  if (prefix === 'lb') {
    // A Ruby codebase with no package list the engine reads: its unused code
    // and its packages are unmeasured, never zero.
    const commits = 38 + Math.round(noise('commits') * 18);
    return { lines: Math.round((31000 + 18.5 * t) * (1 + jitter('lines', 0.006))), repeated: Math.min(3, Math.max(2, round1(2.5 + 0.35 * Math.sin(2 * Math.PI * t / 170) + jitter('repeated', 0.2)))),
      complex: Math.min(12, 6 + Math.floor(Math.max(0, t) / 200)), maxComplexity: Math.min(30, 24 + Math.floor(Math.max(0, t) / 100)), meanComplexity: round1(2.8 + noise('mean') * 0.2),
      testRatio: round2(0.35 + 0.012 * Math.sin(2 * Math.PI * t / 97) + jitter('tests', 0.01)), commits, large: Math.floor(noise('large') * 3) };
  }
  if (prefix === 'pw') {
    const swapped = age >= DEMO_LIBRARY_SWAP_AGE && age <= DEMO_DEPENDENCY_CLEANUP_AGE, cleaned = age > DEMO_DEPENDENCY_CLEANUP_AGE;
    const week = Math.min(4, Math.floor((age - DEMO_LIBRARY_SWAP_AGE) / 7));
    return { lines: Math.round((21500 + 13 * t + (swapped ? 650 : cleaned ? 250 : 0)) * (1 + jitter('lines', 0.006))),
      repeated: round1(3.6 + 0.3 * Math.sin(2 * Math.PI * t / 130) + jitter('repeated', 0.2)), complex: Math.min(18, 11 + Math.floor(Math.max(0, t) / 150)),
      maxComplexity: 29 + Math.min(6, Math.floor(Math.max(0, t) / 160)), meanComplexity: round1(3.1 + noise('mean') * 0.2), testRatio: round2(0.27 + jitter('tests', 0.02)),
      unusedFiles: swapped ? [6, 9, 12, 12, 12][week]! : 2, unusedExports: 8 + Math.floor(noise('exports') * 4),
      dependencies: 41 + (swapped ? 10 : cleaned ? -1 : 0) + Math.min(6, Math.floor(Math.max(0, t) / 200)),
      commits: swapped ? 64 + Math.round(noise('commits') * 10) : 30 + Math.round(noise('commits') * 14), large: swapped ? 4 : Math.floor(noise('large') * 2) };
  }
  if (prefix === 'wp') {
    const base = (a: number) => 41000 + 8.5 * (a + 400);
    const surge = age <= SURGE ? 0 : Math.min(1, (age - SURGE) / DEMO_CODE_SURGE_DAYS);
    const atCutoff = base(SURGE) * 1.45;
    // Most of the surge lands late, so the last month alone grows past a
    // quarter; afterwards growth slows towards a plateau.
    const lines = age <= SURGE ? base(age) : age <= 0 ? base(SURGE) * (1 + 0.45 * surge ** 2) : atCutoff * (1 + 0.1 * (1 - Math.exp(-age / 21))) + 9 * age;
    const testLines = age <= SURGE ? 0.22 * lines : age <= 0 ? 0.22 * base(SURGE) * (1 + 0.06 * surge) : 0.22 * base(SURGE) * 1.06 * (1 + 0.0006 * age);
    const commits = age <= SURGE ? 40 + noise('commits') * 15 : age <= 0 ? 40 + 120 * surge + noise('commits') * 10 : 45 + 160 * Math.exp(-age / 30) + noise('commits') * 10;
    const large = age <= SURGE ? Math.floor(noise('large') * 3) : age <= 0 ? Math.round(14 * surge) + Math.floor(noise('large') * 2) : Math.round(14 * Math.exp(-age / 30)) + Math.floor(noise('large') * 2);
    return { lines: Math.round(lines * (1 + jitter('lines', 0.004))),
      repeated: round1(age <= SURGE ? 3 + jitter('repeated', 0.3) : age <= 0 ? 3 + 6.5 * surge + jitter('repeated', 0.2) : 9.5 + 0.8 * (1 - Math.exp(-age / 45)) + jitter('repeated', 0.2)),
      complex: age <= SURGE ? Math.min(14, 12 + Math.floor(Math.max(0, age + 400) / 170)) : age <= 0 ? 14 + Math.round(6 * surge) : Math.min(30, 20 + Math.floor(age / 60)),
      maxComplexity: age <= SURGE ? 31 : age <= 0 ? 31 + Math.round(16 * surge) : Math.min(60, 47 + Math.floor(age / 90)), meanComplexity: round1(3.3 + 0.9 * (age <= 0 ? surge : 1) + noise('mean') * 0.1),
      testRatio: round2(testLines / lines), unusedFiles: age <= SURGE ? 4 : 5, unusedExports: age <= SURGE ? 7 : 7 + Math.round(5 * surge),
      dependencies: 48 + Math.min(4, Math.floor(Math.max(0, age + 400) / 150)) + (age <= SURGE ? 0 : Math.round(9 * surge)), commits: Math.round(commits), large };
  }
  if (prefix === 'tn') {
    const redesigned = age >= REDESIGNED, since = age - REDESIGN;
    const near = age >= REDESIGN - 10 && age <= REDESIGN + 30;
    return { lines: Math.round((24500 + 6 * t) * (redesigned ? 1.3 : 1) * (1 + jitter('lines', 0.004))),
      repeated: round1(redesigned ? 5.4 + jitter('repeated', 0.3) : 4.2 + 0.25 * Math.sin(2 * Math.PI * t / 110) + jitter('repeated', 0.2)),
      complex: redesigned ? Math.min(24, 19 + Math.floor(since / 120)) : 9 + Math.min(1, Math.floor(Math.max(0, t) / 200)), maxComplexity: redesigned ? 52 : 26,
      meanComplexity: round1((redesigned ? 3.9 : 3.0) + noise('mean') * 0.2), testRatio: round2((redesigned ? 0.07 : 0.09) + jitter('tests', 0.006)),
      unusedFiles: redesigned ? Math.min(18, 3 + Math.round(since * 0.36)) : 2,
      unusedExports: redesigned ? Math.min(12, 6 + Math.round(since * 0.15)) : 5, dependencies: 31 + (redesigned ? 6 : 0) + Math.min(2, Math.floor(Math.max(0, t) / 200)),
      commits: near ? 110 + Math.round(noise('commits') * 20) : 22 + Math.round(noise('commits') * 10), large: near ? 9 + Math.floor(noise('large') * 3) : Math.floor(noise('large') * 2) };
  }
  // At the reference day about 176,000 lines, 1% repeated, 421 hard-to-change
  // functions and more test lines than code, growing steadily.
  return { lines: Math.round((140000 + 90 * t) * (1 + jitter('lines', 0.004))), repeated: round1(1 + 0.1 * Math.sin(2 * Math.PI * t / 90) + jitter('repeated', 0.1)),
    complex: 388 + Math.floor(Math.max(0, t) / 12), maxComplexity: 200 + Math.floor(Math.max(0, t) / 13), meanComplexity: round1(3.4 + noise('mean') * 0.2),
    testRatio: round2(1.03 + jitter('tests', 0.03)), unusedFiles: 7 + Math.floor(noise('files') * 3), unusedExports: 24 + Math.floor(noise('exports') * 5),
    dependencies: 38 + Math.min(12, Math.floor(Math.max(0, t) / 50)), commits: 140 + Math.round(noise('commits') * 34), large: 22 + Math.floor(noise('large') * 12) };
}

/** The results each site's own workflow sends beside the measurement: Weeknight
 * Pantry's copied components break its tests for five weeks around the
 * reference day, Trail Notes' redesign fails one build and brings two
 * vulnerable packages until they are updated, and one more arrives shortly
 * before the reference day. */
function codebaseChecks(prefix: string, age: number): Pick<Record<DemoCodebaseMeasure, number>, 'build_passed' | 'tests_passed' | 'vulnerable_dependencies'> {
  const testsBroken = prefix === 'wp' && age >= -20 && age <= 14;
  const buildBroken = prefix === 'tn' && age >= REDESIGN && age < REDESIGN + 7;
  const vulnerable = prefix !== 'tn' ? 0 : age >= REDESIGN && age < REDESIGN + 21 ? 2 : age >= -10 && age <= 30 ? 1 : 0;
  return { build_passed: buildBroken ? 0 : 1, tests_passed: testsBroken ? 0 : 1, vulnerable_dependencies: vulnerable };
}

/** The sites that send a codebase report: every site but the one still
 * setting up, which has not sent its first. */
export function demoCodebaseReporting(asset: Pick<DemoAsset, 'prefix'>): boolean {
  return asset.prefix in CODEBASE_PROFILES;
}
/** The UTC weekday each site's weekly measurement runs on, Sunday 0. */
export function demoCodebaseWeekday(asset: Pick<DemoAsset, 'prefix'>): number {
  return (DEMO_ASSETS.findIndex(entry => entry.prefix === asset.prefix) + 1) % 7;
}
/** An instant to the second, as the measurement engine writes it. */
const isoSeconds = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/u, 'Z');
/** When a report generated on `date` was measured and when the store received it. */
export function demoCodebaseTimes(seed: string, asset: Pick<DemoAsset, 'id'>, date: string): { generatedAt: string; receivedAt: string } {
  const second = 3 * 3600 + Math.floor(draw(seed, `${asset.id}/codebase/${date}/time`) * 3600);
  const generated = Date.parse(`${date}T00:00:00.000Z`) + second * 1000;
  return { generatedAt: isoSeconds(generated), receivedAt: new Date(generated + (120 + Math.floor(draw(seed, `${asset.id}/codebase/${date}/received`) * 240)) * 1000).toISOString() };
}

/** The envelope a site's measurement sends on `date`, the same whether the
 * seed stores it or the simulator posts it later. */
export function demoCodebaseEnvelope(seed: string, asset: Pick<DemoAsset, 'id' | 'prefix'> & { domain?: string | null }, referenceDate: string, date: string): DemoCodebaseEnvelope {
  const profile = CODEBASE_PROFILES[asset.prefix];
  if (!profile) throw new Error('Only a reporting demo asset sends a codebase report.');
  const age = Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${referenceDate}T00:00:00Z`)) / DAY_MS);
  const noise = (key: string) => draw(seed, `${asset.id}/codebase/${date}/${key}`);
  const stable = (key: string) => draw(seed, `${asset.id}/codebase/${key}`);
  const core = codebaseCore(asset.prefix, age, noise);
  const { lines } = core;
  const duplicatedLines = Math.round(lines * core.repeated / 100);
  const files = Math.round(lines / profile.fileLines);
  const testLines = Math.round(lines * core.testRatio);
  const languageLines = allocate(lines, profile.languages.map(([, share]) => share));
  const languageFiles = allocate(files, profile.languages.map(([, share]) => share));
  const byLanguage = profile.languages.map(([language], i) => ({ language, files: languageFiles[i]!, code_lines: languageLines[i]! }))
    .sort((a, b) => b.code_lines - a.code_lines || a.language.localeCompare(b.language));
  const present = (from: number | undefined) => from === undefined || age >= from;
  // Larger codebases repeat larger blocks: a finding's length scales with the code.
  const scale = lines / codebaseCore(asset.prefix, -400, () => 0.5).lines;
  const duplicateBlocks = Math.round(duplicatedLines / profile.blockLines);
  const duplicates = profile.duplicates.filter(entry => present(entry[2])).slice(0, Math.min(20, duplicateBlocks))
    .map(([paths, length]) => ({ lines: Math.round(length * Math.min(scale, 1.6)), files: paths.slice(0, 10).map(path => ({ path, startLine: 8 + Math.floor(stable(`dup/${path}`) * 220) })) }))
    .sort((a, b) => b.lines - a.lines || a.files[0]!.path.localeCompare(b.files[0]!.path));
  const listed = profile.complex.filter(entry => present(entry[2])).slice(0, Math.min(20, core.complex));
  const complexFunctions = listed.map(([path, name], i) => ({ path, name, line: 12 + Math.floor(stable(`fn/${path}/${name}`) * 400),
    complexity: Math.max(16, Math.round(16 + (core.maxComplexity - 16) * (1 - i / listed.length) ** 1.6)),
    length: 60 + Math.floor(stable(`fn-length/${path}/${name}`) * 140) + Math.round((core.maxComplexity - 16) * (1 - i / listed.length) * 2) }));
  const unused: DemoCodebaseUnused[] = [
    ...profile.unusedFiles.filter(entry => present(entry[1])).slice(0, core.unusedFiles ?? 0).map(([path]) => ({ kind: 'file' as const, path })),
    ...profile.unusedExports.slice(0, core.unusedExports ?? 0).map(([path, name]) => ({ kind: 'export' as const, path, name })),
  ].slice(0, 50);
  const largestFiles = profile.largest.filter(entry => present(entry[2]))
    .map(([path, share]) => ({ path, code_lines: Math.round(lines * share * (0.97 + stable(`size/${path}`) * 0.06)) }))
    .sort((a, b) => b.code_lines - a.code_lines || a.path.localeCompare(b.path)).slice(0, 10);
  const measures: Partial<Record<DemoCodebaseMeasure, number>> = {
    code_lines: lines, comment_lines: Math.round(lines * profile.commentShare), files, languages: byLanguage.length,
    duplicated_lines: duplicatedLines, duplication_percent: round1(duplicatedLines / lines * 100), duplicate_blocks: duplicateBlocks,
    ...(core.unusedFiles === undefined ? {} : { unused_files: core.unusedFiles }),
    ...(core.unusedExports === undefined ? {} : { unused_exports: core.unusedExports }),
    ...(core.dependencies === undefined ? {} : { dependencies_direct: core.dependencies }), functions: Math.round(lines / profile.functionLines), complex_functions: core.complex,
    max_function_complexity: core.maxComplexity, mean_function_complexity: core.meanComplexity, test_lines: testLines, test_ratio: round2(testLines / lines),
    commits_30d: core.commits, files_touched_30d: Math.round(core.commits * profile.touchedPerCommit * (0.85 + noise('touched') * 0.3)) + core.large * 24, large_commits_30d: core.large,
    ...codebaseChecks(asset.prefix, age),
  };
  const { generatedAt } = demoCodebaseTimes(seed, asset, date);
  const unmeasured: Partial<Record<DemoCodebaseMeasure, string>> = {
    ...(core.unusedFiles === undefined ? { unused_files: UNMEASURED.deadCodeLanguages, unused_exports: UNMEASURED.deadCodeLanguages } : {}),
    unused_dependencies: UNMEASURED.unusedDependencies,
    ...(core.dependencies === undefined ? { dependencies_direct: UNMEASURED.noManifest } : {}),
  };
  const jscpd = age < JSCPD_UPGRADE_AGE ? '5.3.2' : '5.4.0';
  const host = asset.domain ? `git.${asset.domain}` : 'git.noticeos.example';
  return {
    asset: asset.id, generatedAt,
    repository: { remote: `${host}/${profile.repo}`, ref: 'main', commit: createHash('sha1').update(`${seed}\0${asset.id}/codebase/${date}/commit`).digest('hex'),
      committedAt: isoSeconds(Date.parse(generatedAt) - (3600 + Math.floor(noise('committed') * 20 * 3600)) * 1000) },
    ...(profile.paths ? { paths: [...profile.paths] } : {}),
    tools: { scc: '3.7.0', jscpd, lizard: '1.24.0' },
    measures, unmeasured, byLanguage, findings: { duplicates, complexFunctions, unused, largestFiles },
  };
}

/** All identities, times, traffic and money originate in this manifest. */
export function generateDemoScenario({ seed, cutoff, release, timeZone = 'UTC', portfolio }: DemoInput) {
  if (typeof seed !== 'string' || seed.length < 1 || seed.length > 128) throw new Error('Name an explicit demo seed.');
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(cutoff) || !Number.isFinite(Date.parse(cutoff)) || new Date(cutoff).toISOString() !== cutoff) throw new Error('Name an exact UTC cutoff.');
  if (!/^[a-f0-9]{40}$/u.test(release)) throw new Error('Name the exact public release commit.');
  if (timeZone !== 'UTC') throw new Error('The scenario uses explicit UTC reporting zones.');
  const referenceDate = clockDay(cutoff, timeZone);
  const period = referenceDate.slice(0, 7);
  // The readable accounting anchor predates the repair baseline and launch. Its
  // genuine costs remain in every month in which it actually existed.
  const referencePeriod = shiftDemoMonth(shiftDemoDay(referenceDate, -70).slice(0, 7), -1);
  const identity = createHash('sha256').update(JSON.stringify({ seed, cutoff, release, timeZone, portfolio, version: SCENARIO_VERSION })).digest('hex');
  const workspaceId: `${string}-${string}-${string}-${string}-${string}` = `${identity.slice(0, 8)}-${identity.slice(8, 12)}-4${identity.slice(13, 16)}-8${identity.slice(17, 20)}-${identity.slice(20, 32)}`;
  const templates = DEMO_ASSETS.map(a => ({ ...a, id: a.isOs ? `os-${identity.slice(32, 48)}` : a.id, createdAt: `${shiftDemoDay(referenceDate, -a.days)}T00:00:00.000Z`, domain: a.isOs ? null : a.id, status: a.days === 24 ? 'baselining' : 'live' }));
  // Limit the source rows before computing observations, reports and accounts.
  // The system record supplies health and shared costs, never a third product.
  const site = (prefix: string) => templates.find(asset => asset.prefix === prefix)!;
  const assets = portfolio === 'hosted'
    ? [...HOSTED_DEMO_ASSETS.map(product => site(product.prefix)), ...templates.filter(asset => asset.isOs)]
    : templates;
  const daily: DemoDay[] = [];
  for (const asset of assets.filter(a => !a.isOs)) {
    const rows: DemoDay[] = [];
    const season = demoSeason(asset.prefix);
    const recipes = asset.prefix === 'wp', trails = asset.prefix === 'tn';
    for (let age = -asset.days; age < 0; age++) {
      const date = shiftDemoDay(referenceDate, age);
      const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
      const annual = season ? Math.cos(demoSeasonAngle(date, season.peakDay)) : Math.sin(2 * Math.PI * (Date.parse(`${date}T00:00:00Z`) / DAY_MS % 365.25) / 365.25);
      const ownWeek = demoWeekShape(asset.prefix)[weekday]!;
      const noise = 0.92 + draw(seed, `${asset.id}/${date}/demand`) * 0.16;
      const shared = 0.96 + draw(seed, `${date}/shared-demand`) * 0.08;
      const trend = asset.days === 24 ? (1 + (24 + age) * 0.027)
        : trails ? (1 + (400 + age) * 0.0002) * demoSlide(age)
          : (1 + (400 + age) * (recipes ? 0.0006 : 0.00015));
      const referralSpike = !season && age >= -95 && age <= -93;
      const repair = asset.prefix === 'lb' && age >= -60 && age <= -43;
      // The recipe site's faster pages shipped a week before the reference day
      // (`manifest.ship`): a modest lift, still inside its 28-day comparison.
      const faster = recipes && age >= -7;
      const base = asset.days === 24 ? 18 : asset.prefix === 'lb' ? 2000 : recipes ? 5000 : trails ? 3300 : 820;
      const amplitude = season ? season.amplitude : asset.prefix === 'pw' ? 0.2 : 0.09;
      const traffic = Math.max(1, Math.round(base * ownWeek * (1 + annual * amplitude) * noise * shared * trend * (referralSpike ? 1.7 : 1) * (repair ? 0.68 : 1) * (faster ? 1.09 : 1)));
      rows.push({ pageViews: 0, activeUsers: 0, events: 0, eventCount: 0, clicks: 0, impressions: 0, ctr: 0, position: 0, reportMissing: false, pulseMissing: false, provisional: false, asset: asset.id, date, sessions: traffic, age });
    }
    // This completed month is the brief's exact readable accounting anchor.
    const anchor = rows.filter(r => r.date.startsWith(referencePeriod));
    if (asset.sessions !== null) {
      const counts = allocate(asset.sessions, anchor.map(r => r.sessions));
      anchor.forEach((r, i) => { r.sessions = counts[i]!; });
    }
    const shape = demoTrafficShape(asset.prefix);
    if (asset.prefix === 'lb') {
      // The repair's story starts with an alert on this day. For some cutoffs the
      // noise hides the drop, so it falls further until the rule finds it. Every
      // other cutoff keeps its history: a running demo refuses one that changed.
      const day = (age: number) => rows.find(row => row.age === age)!;
      const events = (age: number) => Math.round(day(age).sessions * shape.events);
      while (!raisesDropAlert(events(-60), [-67, -74, -81, -88].map(events))) day(-60).sessions -= 1;
    }
    for (const row of rows) {
      // Pinwell's saves broke two days ago and are still broken; the recipe
      // site's saves failed for one day and came back the next.
      const rate = asset.prefix === 'pw' && row.age >= -2 ? 0.001 : recipes && row.age === -2 ? shape.events * 0.15 : shape.events;
      row.pageViews = Math.round(row.sessions * (shape.pages + draw(seed, `${asset.id}/${row.date}/pages`) * shape.pagesSpread));
      row.activeUsers = Math.max(1, Math.round(row.sessions * shape.activeUsers));
      row.events = Math.round(row.sessions * rate);
      row.eventCount = row.pageViews + row.sessions + row.events;
      row.clicks = Math.round(row.sessions * shape.clicks);
      row.impressions = row.clicks * shape.impressionsPerClick + Math.round(draw(seed, `${asset.id}/${row.date}/search`) * 100);
      row.ctr = row.clicks / row.impressions;
      row.position = Math.round((shape.position + draw(seed, `${asset.id}/${row.date}/position`) * shape.positionSpread) * 100) / 100;
      row.reportMissing = asset.prefix === 'pw' && row.age === -5;
      row.pulseMissing = asset.prefix === 'lb' && row.age >= -DEMO_REPORT_GAP_DAYS;
      // GA4 keeps yesterday provisional until it is collected again.
      row.provisional = row.age >= -1;
      daily.push(row);
    }
  }
  // Ad estimates for every recorded day; the store holds those reported by the cutoff.
  const adDays = new Map<string, number>();
  for (const asset of assets.filter(a => a.adRpm)) {
    for (const row of daily.filter(d => d.asset === asset.id)) adDays.set(`${asset.id}/${row.date}`, demoAdRevenueMinor(seed, asset, row.date, row.sessions));
  }
  const reportedThrough = demoAdReportedThrough(cutoff);
  const adRevenue: DemoAdDay[] = assets.filter(a => a.adRpm).flatMap(asset => daily
    .filter(d => d.asset === asset.id && d.date <= reportedThrough)
    .map(d => ({ asset: asset.id, siteId: demoAdSiteId(asset), date: d.date, minor: adDays.get(`${asset.id}/${d.date}`)!,
      recordedAt: `${shiftDemoDay(d.date, 1)}T14:10:00.000Z` })));
  // Subscription income for every recorded day complete by the cutoff, as the
  // collector records it; the current month has no ledger row beside it.
  const subscriptionsThrough = demoSubscriptionReportedThrough(cutoff);
  const subscriptionDays: DemoSubscriptionDay[] = assets.filter(a => a.revenueFamily === 'subs').flatMap(asset => daily
    .filter(d => d.asset === asset.id && d.date <= subscriptionsThrough)
    .map(d => ({ asset: asset.id, account: demoSubscriptionAccount(asset), date: d.date, minor: demoSubscriptionMinor(seed, asset, d.date),
      recordedAt: `${shiftDemoDay(d.date, 1)}T01:00:00.000Z` })));
  const ledger: DemoLedger[] = [];
  const add = (row: Omit<DemoLedger, 'key' | 'currency' | 'note'>, note = 'Synthetic demo accounting.') => { const value = { key: `ledger-${ledger.length + 1}`, currency: 'USD', note, ...row }; ledger.push(value); return value.key; };
  for (let offset = -12; offset <= 0; offset++) {
    const month = shiftDemoMonth(period, offset);
    const anchorMonth = month === referencePeriod;
    const monthEnd = shiftDemoDay(`${shiftDemoMonth(month, 1)}-01`, -1);
    const recordedAt = offset === 0 ? cutoff : `${monthEnd}T23:00:00.000Z`;
    for (const asset of assets) {
      if (asset.createdAt.slice(0, 10) > monthEnd) continue;
      add({ asset: asset.id, period: month, kind: 'cost', family: asset.isOs ? 'os-overhead' : 'infra', minor: asset.cost, state: 'reconciled', source: demoRecurringCost(asset).source, recordedAt }, offset === 0 ? 'Synthetic prepaid operating bill recorded this month.' : 'Synthetic demo accounting.');
      // A finished month's model usage, after the OS's own bill; the current
      // month's is booked by the simulator once the month ends.
      if (asset.isOs && offset < 0) {
        add({ asset: asset.id, period: month, kind: 'cost', family: 'inference', minor: anchorMonth ? 4200 : demoInferenceCostMinor(seed, asset.id, month), state: 'estimated',
          source: DEMO_INFERENCE_SOURCE, recordedAt }, 'Synthetic model usage export; no real charge.');
      }
      if (asset.adRpm) {
        // Months paid before the reference day are reconciled; later months
        // stay the network's daily estimates until their payment arrives.
        const dates = daily.filter(d => d.asset === asset.id && d.date.startsWith(month)).map(d => d.date);
        const payment = demoAdPayment(seed, asset, month, dates.map(date => adDays.get(`${asset.id}/${date}`)!));
        if (dates.length && monthEnd < referenceDate && payment.paidOn < referenceDate) {
          add({ asset: asset.id, period: month, kind: 'revenue', family: 'ads', minor: payment.minor, state: 'reconciled', source: 'mediavine',
            coverageStart: `${month}-01`, coverageEnd: monthEnd, coverageComplete: true, recordedAt: `${payment.paidOn}T15:00:00.000Z` },
          'Synthetic ad network payment; no real payout.');
        }
      }
      if (asset.revenue === null || asset.revenueFamily === null) continue;
      const coverageStart = `${month}-01`;
      // A finished month's subscription income is booked under the Stripe
      // source, so Money names it as subscriptions; no Stripe account is read.
      // It replaces that month's daily figures in Money. Other recorded income
      // has no collector, so it carries no source and Money names it by its
      // family.
      const source = asset.revenueFamily === 'subs' ? STRIPE_REVENUE_SOURCE : null;
      if (offset === 0) {
        // The current month's subscription income is its daily figures above.
        if (asset.revenueFamily === 'subs') continue;
        // A fictional first posting precedes any current-period receipt. No
        // scheduled or future sale is booked; coverage ends at this cutoff.
        const firstPosting = `${month}-01T01:00:00.000Z`;
        if (cutoff < firstPosting) continue;
        const elapsedDays = (Date.parse(cutoff) - Date.parse(firstPosting)) / DAY_MS;
        const collected = Math.round(asset.revenue * Math.min(0.95, 0.125 + elapsedDays * 0.025));
        add({ asset: asset.id, period: month, kind: 'revenue', family: asset.revenueFamily, minor: collected, state: 'reconciled', source, recordedAt: cutoff, coverageStart, coverageEnd: referenceDate, coverageComplete: false }, 'Synthetic partial-month income; later receipts are not yet recorded.');
        continue;
      }
      // Recorded income is independent of traffic. These monthly entries do
      // not describe recurring contracts or payment dates.
      const reconciled = anchorMonth ? asset.revenue : Math.round(asset.revenue * (0.9 + draw(seed, `${asset.id}/${month}/income`) * 0.2));
      const estimate = Math.round(reconciled * (offset === -6 ? 1.04 : 1));
      const estimated = add({ asset: asset.id, period: month, kind: 'revenue', family: asset.revenueFamily, minor: estimate, state: 'estimated', source, coverageStart, coverageEnd: monthEnd, coverageComplete: true, recordedAt: `${monthEnd}T22:00:00.000Z` });
      add({ asset: asset.id, period: month, kind: 'revenue', family: asset.revenueFamily, minor: reconciled, state: 'reconciled', source, coverageStart, coverageEnd: monthEnd, coverageComplete: true, supersedes: estimated, recordedAt });
    }
  }
  const pulses: DemoPulse[] = [];
  for (const asset of assets.filter(a => !a.isOs)) {
    const rows = daily.filter(d => d.asset === asset.id);
    let total = 0;
    rows.forEach((row, i) => {
      // A night with no report sends no envelope; the site's own all-time
      // counter keeps counting, so the next report's total includes it.
      total += row.events;
      if (row.pulseMissing) return;
      const recent = rows.slice(Math.max(0, i - 6), i + 1);
      const metrics: DemoPulse['metrics'] = {
        [asset.event!]: { last24h: row.events, avg7d: recent.reduce((sum, r) => sum + r.events, 0) / recent.length, total },
      };
      // Pinwell reports distinct active accounts separately from web traffic.
      // Returning accounts count once per day and only once in the lifetime total.
      if (portfolio === 'hosted' && asset.prefix === 'pw') {
        const accounts = (date: string) => 128 + Math.floor(draw(seed, `pinwell/${date}/accounts`) * 40);
        metrics.signed_in_users = {
          last24h: accounts(row.date), avg7d: recent.reduce((sum, day) => sum + accounts(day.date), 0) / recent.length,
          total: 980 + 4 * i,
        };
      }
      pulses.push({ asset: asset.id, date: row.date, generatedAt: `${row.date}T23:30:00.000Z`, capabilities: Object.keys(metrics), metrics });
    });
  }
  // Each reporting site's weekly measurement over its whole history, and the
  // latest one before the cutoff, so the newest report is a current one.
  const codebaseRuns: DemoCodebaseRun[] = [];
  for (const asset of assets.filter(entry => demoCodebaseReporting(entry))) {
    const weekday = demoCodebaseWeekday(asset);
    const dates: string[] = [];
    for (let age = -asset.days; age < 0; age++) {
      const date = shiftDemoDay(referenceDate, age);
      if (new Date(`${date}T12:00:00Z`).getUTCDay() === weekday) dates.push(date);
    }
    const nearest = demoCodebaseTimes(seed, asset, referenceDate).receivedAt <= cutoff ? referenceDate : shiftDemoDay(referenceDate, -1);
    if (!dates.includes(nearest)) dates.push(nearest);
    for (const date of dates) codebaseRuns.push({ asset: asset.id, date, receivedAt: demoCodebaseTimes(seed, asset, date).receivedAt });
  }
  // Story identifiers come from the complete fixture. Only selected products
  // contribute projects or task history to this particular workspace.
  const taskFacts = generateDemoTaskFacts({ assets: templates, seed, referenceDate, cutoff });
  const selected = new Set(assets.map(asset => asset.id));
  const belongs = (row: { asset: string }) => selected.has(row.asset);

  const day = (offset: number, time: string) => `${shiftDemoDay(referenceDate, offset)}T${time}.000Z`;
  const stories = {
    repair: { asset: site('lb').id, findingDate: shiftDemoDay(referenceDate, -60), ref: taskFacts.storyIds.repair, readbackTaskId: taskFacts.storyIds.readback, annotationAt: day(-42, '12:00:00'), registeredAt: day(-42, '00:00:00'), baselineStart: shiftDemoDay(referenceDate, -70), baselineEnd: shiftDemoDay(referenceDate, -43), checkAt: day(-14, '23:59:00'), watchId: 'demo-navigation-repair' },
    problem: { asset: site('pw').id, ref: taskFacts.storyIds.problem, date: shiftDemoDay(referenceDate, -2), metric: site('pw').event },
  };
  // A change shipped a week ago with its comparison still counting: the
  // recipe site's faster pages, annotated when its task closed and watched on
  // sessions for 28 days against the 28 days before it. No outcome is claimed.
  const ship = { asset: site('wp').id, ref: taskFacts.storyIds.ship, readbackTaskId: taskFacts.storyIds.shipReadback, annotationAt: day(-7, '15:00:00'), registeredAt: day(-7, '00:00:00'), baselineStart: shiftDemoDay(referenceDate, -35), baselineEnd: shiftDemoDay(referenceDate, -8), checkOffsets: [28], watchId: 'demo-faster-recipe-pages' };
  // The outdoor guide's redesign shipped into its slide. Its comparison
  // reached its final check eight days ago; the release's evaluator reads it
  // from the stored sessions, and the verdict is whatever that reading says.
  const slide = { asset: site('tn').id, ref: taskFacts.storyIds.slide, readbackTaskId: taskFacts.storyIds.slideReadback, annotationAt: day(DEMO_REDESIGN_AGE, '15:00:00'), registeredAt: day(DEMO_REDESIGN_AGE, '00:00:00'), baselineStart: shiftDemoDay(referenceDate, DEMO_REDESIGN_AGE - 28), baselineEnd: shiftDemoDay(referenceDate, DEMO_REDESIGN_AGE - 1), checkAt: day(DEMO_REDESIGN_AGE + 28, '23:59:00'), watchId: 'demo-trail-redesign' };
  // The recipe site's saves failed for one day; its next report was back to
  // normal, which closed the alert. Pinwell's repair shipped hours ago, after
  // its last report, so its alert stays open until a report says otherwise.
  const dip = { asset: site('wp').id, date: shiftDemoDay(referenceDate, -2), metric: site('wp').event, resolvedAt: day(-1, '23:30:00') };
  const fix = { asset: site('pw').id, ref: taskFacts.storyIds.problem, annotationAt: new Date(Date.parse(cutoff) - 4 * 3_600_000).toISOString() };
  const reportGap = { asset: site('lb').id, from: shiftDemoDay(referenceDate, -DEMO_REPORT_GAP_DAYS) };
  const adSites = assets.filter(a => a.adRpm).map(asset => ({ asset: asset.id, siteId: demoAdSiteId(asset) }));
  const subscriptionSites = assets.filter(a => a.revenueFamily === 'subs').map(asset => ({ asset: asset.id, account: demoSubscriptionAccount(asset) }));
  // Pinwell's cleanup deploy removed the packages its library swap left behind;
  // the next weekly report reads them gone.
  const dependencyCleanup = { asset: site('pw').id, annotationAt: day(DEMO_DEPENDENCY_CLEANUP_AGE, '16:00:00') };
  return { manifest: { synthetic: true, scenarioVersion: SCENARIO_VERSION, seed, cutoff, release, timeZone, ...(portfolio && { portfolio }), providerTimeZone: timeZone, referenceDate, referencePeriod, workspaceId, identities: assets.map(({ id, prefix, name, createdAt }) => ({ id, prefix, name, createdAt })), taskProjects: taskFacts.projects.filter(belongs), adSites, subscriptionSites, stories, ship, slide, dip, fix, reportGap, dependencyCleanup }, assets, daily, ledger, adRevenue, subscriptionDays, pulses, codebaseRuns, tasks: taskFacts.tasks.filter(belongs) };
}

/** A day's counts as each source reports them. */
export function demoSourceValues(row: DemoDay, integration: 'ga4' | 'gsc' | 'bing-webmaster'): Record<string, number> {
  if (integration === 'ga4') return { sessions: row.sessions, active_users: row.activeUsers, page_views: row.pageViews, event_count: row.eventCount };
  if (integration === 'gsc') return { clicks: row.clicks, impressions: row.impressions, ctr: row.ctr, position: row.position };
  return { clicks: Math.round(row.clicks * DEMO_BING_SHARE), impressions: Math.round(row.impressions * DEMO_BING_SHARE) };
}

/** The seeded codebase reports with their envelopes. The scenario keeps only
 * when each ran: every envelope derives from the seed. */
export function demoCodebaseReports(scenario: Pick<DemoScenario, 'manifest' | 'assets' | 'codebaseRuns'>): DemoCodebaseReport[] {
  const { seed, referenceDate } = scenario.manifest;
  return scenario.codebaseRuns.map(run => ({ ...run, envelope: demoCodebaseEnvelope(seed, scenario.assets.find(asset => asset.id === run.asset)!, referenceDate, run.date) }));
}

export function demoScenarioHash(scenario: DemoScenario) {
  return createHash('sha256').update(JSON.stringify(scenario)).digest('hex');
}

export type DemoScenario = ReturnType<typeof generateDemoScenario>;
