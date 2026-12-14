/** Portable configuration meaning. No storage, bindings, or runtime globals. */
/** The exact documents resolved for one Tower request. Shared with the
 * hosted receiver, so a private caller cannot expand a settings read. */
export const TOWER_CONFIG_FILES = Object.freeze({
  constants: 'config/constants.json',
  pull: 'config/pull.json',
  integrations: 'config/integrations.json',
  counters: 'config/counters.json',
  dashboard: 'config/tower.json',
  serpPanel: 'config/serp-panel.json',
  signalPanels: 'config/signal-panels.json',
  valueEvents: 'config/value-events.json',
  ga4EventParams: 'config/ga4-custom-dimensions.json',
  domainCosts: 'config/domain-costs.json',
  recurringCosts: 'config/recurring-costs.json',
  entities: 'config/entities.json',
  beads: 'config/beads.json',
} as const);

export const ASSET_STATUSES = ['pre-launch', 'onboarding', 'baselining', 'live', 'retired'] as const;
export type AssetStatus = (typeof ASSET_STATUSES)[number];

/** Product categories; adding a category does not enable or disable features. */
export const ASSET_TYPES = ['website', 'web-app', 'mobile-app'] as const;
export type AssetType = (typeof ASSET_TYPES)[number];
export const DEFAULT_ASSET_TYPE: AssetType = 'website';
export const ASSET_TYPE_LABEL: Readonly<Record<AssetType, string>> = {
  website: 'Website (marketing/landing)',
  'web-app': 'Web app (SaaS)',
  'mobile-app': 'Mobile app',
};
export function isAssetType(value: unknown): value is AssetType {
  return typeof value === 'string' && (ASSET_TYPES as readonly string[]).includes(value);
}
/** Older configurations and payloads have no category. */
export function assetTypeOf(value: { assetType?: AssetType | null } | null | undefined): AssetType {
  return value?.assetType ?? DEFAULT_ASSET_TYPE;
}

/**
 * A stage move is recorded as a timeline row because `assets.status` holds only
 * where an asset is; Restore reads the previous stage from the timeline. The
 * Tower and `pnpm config:apply` both write it, so both read these. The kind is
 * `config` because `annotations.kind` is a CHECK constraint and a stage is a
 * stored setting on the asset.
 */
export const LIFECYCLE_ANNOTATION_KIND = 'config';

/** What a lifecycle-move `ref` starts with, so an operator-written ref can never
 * be mistaken for one. */
export const LIFECYCLE_REF_PREFIX = 'lifecycle:';

/**
 * The `ref` one stage move is stored under (`lifecycle:baselining>retired`).
 * Part of the row's `(asset, at, kind, ref)` identity, so a retried write
 * collapses into one row and two moves in the same second stay two.
 */
export function lifecycleMoveRef(move: { from: AssetStatus; to: AssetStatus }): string {
  return `${LIFECYCLE_REF_PREFIX}${move.from}>${move.to}`;
}

export const STORE_COLUMNS = ['status', 'sense_only', 'display_name'] as const;
export type StoreColumn = (typeof STORE_COLUMNS)[number];
export const DISPLAY_NAME_MAX = 80;
export const ASSET_ID_MAX = 128;

// These existing vocabularies deliberately differ. A configuration reference
// does not create an asset; merging the rules would change accepted input.
export const ASSET_ID_RE = /^[a-z0-9.-]+$/;
export const CONFIG_ASSET_KEY_SOURCE = '[a-z0-9][a-z0-9._-]*';
export const CONFIG_ASSET_KEY_RE = new RegExp(`^${CONFIG_ASSET_KEY_SOURCE}$`);
export const DOMAIN_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

export const TEMPO_MPP_POINTER = '/tempoMpp';
export const TEMPO_MPP_MAINNET = 4217;
export const TEMPO_MPP_TESTNET = 42431;
export const TEMPO_ADDRESS = /^0x[0-9a-f]{40}$/i;
export const TEMPO_HASH = /^0x[0-9a-f]{64}$/i;

export type TempoMppChain = typeof TEMPO_MPP_MAINNET | typeof TEMPO_MPP_TESTNET;
export type TempoMppSettings = {
  chainId: TempoMppChain;
  wallet: string;
  token: string;
  startBlock: number;
  enabled: boolean;
  mappings: { realm: string; asset: string }[];
};

export function readTempoMppSettings(value: unknown): TempoMppSettings | null {
  if (!isPlainObject(value) || Object.keys(value).length !== 6 ||
      (value.chainId !== TEMPO_MPP_MAINNET && value.chainId !== TEMPO_MPP_TESTNET) ||
      typeof value.wallet !== 'string' || !TEMPO_ADDRESS.test(value.wallet) ||
      typeof value.token !== 'string' || !TEMPO_ADDRESS.test(value.token) ||
      typeof value.startBlock !== 'number' || !Number.isSafeInteger(value.startBlock) || value.startBlock < 0 ||
      typeof value.enabled !== 'boolean' || !Array.isArray(value.mappings) || value.mappings.length > 100 ||
      (value.enabled && value.mappings.length === 0)) return null;
  const realms = new Set<string>();
  const mappings: TempoMppSettings['mappings'] = [];
  for (const row of value.mappings) {
    if (!isPlainObject(row) || Object.keys(row).length !== 2 ||
        typeof row.realm !== 'string' || row.realm.length > 255 || row.realm.trim() !== row.realm ||
        row.realm.length === 0 || /[\u0000-\u001f\u007f]/u.test(row.realm) || realms.has(row.realm) ||
        typeof row.asset !== 'string' || row.asset.length > ASSET_ID_MAX || !ASSET_ID_RE.test(row.asset)) return null;
    realms.add(row.realm);
    mappings.push({ realm: row.realm, asset: row.asset });
  }
  return { chainId: value.chainId, wallet: value.wallet, token: value.token, startBlock: value.startBlock, enabled: value.enabled, mappings };
}

/** A saved cover choice references a local image by its SHA-256 or forces the fallback. */
export const SITE_COVER_PATTERN = '^(?:pattern|[0-9a-f]{64})$';

export const ADSENSE_SITE_PATTERN = '^accounts/pub-[0-9]+/sites/[A-Za-z0-9_-]+$';
const ADSENSE_SITE = new RegExp(ADSENSE_SITE_PATTERN, 'u');

export function isAdSenseSite(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 160 && ADSENSE_SITE.test(value);
}

export function adSenseAssignments(register: unknown): { asset: string; site: string; paused: boolean }[] {
  if (!isPlainObject(register) || !isPlainObject(register.assets)) return [];
  return Object.entries(register.assets).flatMap(([asset, lanes]) => {
    if (!isPlainObject(lanes) || !isPlainObject(lanes.adsense)) return [];
    const { adsenseSite, status } = lanes.adsense;
    return isAdSenseSite(adsenseSite) ? [{ asset, site: adsenseSite, paused: status === 'skipped' || status === 'not-applicable' }] : [];
  });
}

export const STRIPE_REVENUE_LANE = 'subscriptions';
export const STRIPE_PRODUCTS_POINTER = '/stripeProducts';
export const STRIPE_ACCOUNT_ID = /^acct_[a-zA-Z0-9]+$/;

export type StripeProductMapping = {
  accountId: string;
  products: Record<string, string>;
};

export function readStripeProductMapping(value: unknown): StripeProductMapping | null {
  if (!isPlainObject(value) || Object.keys(value).length !== 2 ||
      typeof value.accountId !== 'string' || !STRIPE_ACCOUNT_ID.test(value.accountId) ||
      !isPlainObject(value.products)) return null;
  const products: Record<string, string> = {};
  for (const [id, asset] of Object.entries(value.products)) {
    if (!stripeProductId(id) || typeof asset !== 'string' || asset.length > ASSET_ID_MAX || !ASSET_ID_RE.test(asset)) return null;
    products[id] = asset;
  }
  return { accountId: value.accountId, products };
}

// Stripe also allows product IDs supplied by the business.
export function stripeProductId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= 255 &&
    !/[\x00-\x1f\x7f]/u.test(id) && !Object.hasOwn(Object.prototype, id) && id !== 'prototype';
}

export function stripeProductTargets(mapping: StripeProductMapping): { asset: string; account: string }[] {
  return [...new Set(Object.values(mapping.products))].sort()
    .map((asset) => ({ asset, account: mapping.accountId }));
}


export function stripeRevenueAssignments(register: unknown): { asset: string; account: string }[] {
  if (!isPlainObject(register) || !isPlainObject(register.assets)) return [];
  return Object.entries(register.assets).flatMap(([asset, lanes]) => {
    if (!isPlainObject(lanes)) return [];
    const cell = lanes[STRIPE_REVENUE_LANE];
    if (!isPlainObject(cell) || cell.status === 'skipped' || cell.status === 'not-applicable') return [];
    const account = cell.stripeAccountId;
    return typeof account === 'string' && account !== '' ? [{ asset, account }] : [];
  });
}

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

// ── PostHog per-asset settings ──────────────────────────────────────────────
// One rule for three readers: the store save (scripts/config-registers.mjs
// `fieldRefusal`), the Tower's funnel editor, and the ingest collector, which
// refuses a funnel the save would have refused rather than sending it to
// PostHog. Plain functions, no schema library: the save path is plain Node.

/** PostHog Cloud regions. `us` is us.posthog.com, `eu` is eu.posthog.com. */
export const POSTHOG_HOSTS = ['us', 'eu'] as const;
export type PosthogHost = (typeof POSTHOG_HOSTS)[number];
/** A PostHog project id: digits only, as the project settings page shows it. */
export const POSTHOG_PROJECT_ID_SOURCE = '^[1-9][0-9]{0,11}$';
export const POSTHOG_FUNNEL_LIMITS = {
  maxFunnels: 10,
  minSteps: 2,
  maxSteps: 10,
  idMaxLength: 40,
  nameMaxLength: 80,
  eventMaxLength: 200,
  pathMaxLength: 300,
} as const;
/** A funnel id is a short kebab-case key, stable across renames of its name. */
export const POSTHOG_FUNNEL_ID_SOURCE = '^[a-z0-9]+(?:-[a-z0-9]+)*$';
/** An event name as PostHog stores it (`$pageview`, `form_start`, `Sign up`).
 * Quotes, backslashes, braces and control characters are refused: the
 * collector passes names as query values, and a name no site would send is
 * more likely a paste error than an event. */
export const POSTHOG_EVENT_NAME_SOURCE = '^[$A-Za-z0-9_][A-Za-z0-9_ .:/$-]*$';
/** A page path, compared exactly with `$pathname`: starts with `/`, no query
 * string, no fragment, no spaces. */
export const POSTHOG_PATH_SOURCE = "^/[A-Za-z0-9._~!$&()*+,;=:@%/-]*$";

export interface PosthogFunnelStep {
  event: string;
  path?: string;
}
export interface PosthogFunnel {
  id: string;
  name: string;
  steps: PosthogFunnelStep[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Why a funnels list cannot be saved, as one sentence naming the funnel and
 * step, or null when it is fine. An empty list is valid: it means "no funnels",
 * and the collector skips the funnels family with that reason.
 */
export function posthogFunnelsRefusal(value: unknown, name = 'funnels'): string | null {
  const limits = POSTHOG_FUNNEL_LIMITS;
  if (!Array.isArray(value)) return `${name} must be a list of funnels`;
  if (value.length > limits.maxFunnels) return `${name} holds at most ${limits.maxFunnels} funnels`;
  const idRe = new RegExp(POSTHOG_FUNNEL_ID_SOURCE);
  const eventRe = new RegExp(POSTHOG_EVENT_NAME_SOURCE);
  const pathRe = new RegExp(POSTHOG_PATH_SOURCE);
  const seen = new Set<string>();
  for (const [index, funnel] of value.entries()) {
    const at = `${name}[${index + 1}]`;
    if (!isPlainObject(funnel)) return `${at} must be a funnel with an id, a name and steps`;
    const extra = Object.keys(funnel).find((key) => !['id', 'name', 'steps'].includes(key));
    if (extra !== undefined) return `${at} has an unknown field ${extra}; a funnel holds id, name and steps`;
    const { id, name: label, steps } = funnel;
    if (typeof id !== 'string' || id === '') return `${at} needs an id`;
    if (id.length > limits.idMaxLength || !idRe.test(id)) {
      return `${at} id must be lowercase letters, digits and dashes (${limits.idMaxLength} characters or fewer)`;
    }
    if (seen.has(id)) return `${at} repeats the funnel id ${id}`;
    seen.add(id);
    if (typeof label !== 'string' || label.trim() === '') return `${at} (${id}) needs a name`;
    if (label.length > limits.nameMaxLength) {
      return `${at} (${id}) name must be ${limits.nameMaxLength} characters or fewer`;
    }
    if (!Array.isArray(steps)) return `${at} (${id}) needs a list of steps`;
    if (steps.length < limits.minSteps || steps.length > limits.maxSteps) {
      return `${at} (${id}) needs ${limits.minSteps} to ${limits.maxSteps} steps`;
    }
    for (const [stepIndex, step] of steps.entries()) {
      const stepAt = `${at} (${id}) step ${stepIndex + 1}`;
      if (!isPlainObject(step)) return `${stepAt} must be an event, optionally with a path`;
      const stepExtra = Object.keys(step).find((key) => !['event', 'path'].includes(key));
      if (stepExtra !== undefined) return `${stepAt} has an unknown field ${stepExtra}; a step holds event and path`;
      const { event, path } = step;
      if (typeof event !== 'string' || event === '') return `${stepAt} needs an event name`;
      if (event.length > limits.eventMaxLength || !eventRe.test(event) || event.trim() !== event) {
        return `${stepAt} event must be an event name as PostHog shows it, such as $pageview or form_start`;
      }
      if (path !== undefined) {
        if (typeof path !== 'string' || path.length > limits.pathMaxLength || !pathRe.test(path)) {
          return `${stepAt} path must start with / and hold no spaces, query string or #`;
        }
      }
    }
  }
  return null;
}

// ── Assets that send no nightly report ──────────────────────────────────────
// The operator's declaration that an asset owes the OS no nightly report, so
// the report's absence is a state and never a failure. One list in the saved
// constants, written whole by the asset's Settings switch, read by the ingest
// freshness cron and by every Tower surface that counts the obligation. Whether
// a report is OWED is decided in `reporting.ts`; this is only where the list
// lives and what shape it may take.

/** The document that holds the declaration. */
export const NO_NIGHTLY_REPORT_FILE = 'config/constants.json';
/** Its one pointer: a list of asset ids. Absent until the first asset declares. */
export const NO_NIGHTLY_REPORT_POINTER = '/no_nightly_report';

/** Why a declaration list cannot be saved, or null when it can. */
export function noNightlyReportRefusal(value: unknown): string | null {
  if (!Array.isArray(value)) return 'The assets with no nightly report must be a list of asset ids';
  const seen = new Set<string>();
  for (const id of value) {
    if (typeof id !== 'string' || !CONFIG_ASSET_KEY_RE.test(id)) {
      return `${JSON.stringify(id)} is not an asset id`;
    }
    if (seen.has(id)) return `${id} is listed twice`;
    seen.add(id);
  }
  return null;
}

/** The pipeline's check for an op that touches the declaration: the list is
 * written whole, never one entry at a time, and must be a list of asset ids. */
export function noNightlyReportOpRefusal(op: {
  file?: unknown;
  pointer?: unknown;
  kind?: unknown;
  value?: unknown;
}): string | null {
  if (op.file !== NO_NIGHTLY_REPORT_FILE || typeof op.pointer !== 'string') return null;
  if (op.pointer !== NO_NIGHTLY_REPORT_POINTER && !op.pointer.startsWith(`${NO_NIGHTLY_REPORT_POINTER}/`)) {
    return null;
  }
  if (op.pointer !== NO_NIGHTLY_REPORT_POINTER) {
    return 'Save the assets with no nightly report as one list';
  }
  return op.kind === 'file-json-delete' ? null : noNightlyReportRefusal(op.value);
}

/**
 * The declared asset ids in a constants document, or null when it declares
 * none at all (the key is absent — the state a writer creates rather than
 * replaces). Total over an untrusted body: anything that is not a list of ids
 * reads as the ids it does hold, so one bad entry never silences the rest.
 */
export function noNightlyReportAssets(constants: unknown): string[] | null {
  if (!isPlainObject(constants) || !(NO_NIGHTLY_REPORT_POINTER.slice(1) in constants)) return null;
  const held = constants[NO_NIGHTLY_REPORT_POINTER.slice(1)];
  if (!Array.isArray(held)) return [];
  return held.filter((id): id is string => typeof id === 'string' && CONFIG_ASSET_KEY_RE.test(id));
}

export const PORTFOLIO_REVIEW_FILE = 'config/constants.json';
export const PORTFOLIO_REVIEW_POINTER = '/portfolio_brief/asset_ids';

/** Stored under this key so existing installations retain their preference. */
export const DISCORD_REVENUE_KEY = 'discord_mediavine_revenue';

export function discordRevenueEnabled(constants: unknown): boolean {
  return isPlainObject(constants) && constants[DISCORD_REVENUE_KEY] === true;
}
export interface PortfolioReviewConfig { assetIds: string[] | null }

export function portfolioReviewRefusal(value: unknown): string | null {
  if (value === null) return null;
  if (!Array.isArray(value) || value.length > 10_000 || value.some(id => typeof id !== 'string' || !CONFIG_ASSET_KEY_RE.test(id)) || new Set(value).size !== value.length) {
    return 'AI review assets must be null or a list of distinct asset ids';
  }
  return null;
}

/** Invalid saved selections exclude all assets rather than broadening disclosure. */
export function portfolioReviewAssetIds(constants: unknown): string[] | null {
  if (!isPlainObject(constants)) return [];
  if (!('portfolio_brief' in constants)) return null;
  const block = constants.portfolio_brief;
  if (!isPlainObject(block)) return [];
  if (!('asset_ids' in block) || block.asset_ids === null) return null;
  return portfolioReviewRefusal(block.asset_ids) === null ? [...block.asset_ids as string[]] : [];
}

export function portfolioReviewOpRefusal(op: {file?: unknown; pointer?: unknown; kind?: unknown; value?: unknown}): string | null {
  if (op.file !== PORTFOLIO_REVIEW_FILE || typeof op.pointer !== 'string') return null;
  if (op.pointer === '/portfolio_brief') {
    return op.kind === 'file-json-delete' || (isPlainObject(op.value) && Object.keys(op.value).length === 1 && 'asset_ids' in op.value && portfolioReviewRefusal(op.value.asset_ids) === null)
      ? null : 'Save the AI review asset selection as one list';
  }
  if (!op.pointer.startsWith('/portfolio_brief/')) return null;
  if (op.pointer !== PORTFOLIO_REVIEW_POINTER) return 'Save the AI review asset selection as one list';
  return op.kind === 'file-json-delete' ? null : portfolioReviewRefusal(op.value);
}

// ── The older single-asset credential binding ───────────────────────────────
// One rule for every reader; no site is written down anywhere.

/**
 * Which asset an older single-asset binding serves: the first asset, in the
 * installation's own data-source register order (`config/integrations.json`
 * `/assets`, store first), whose entry has `lane`. Null, and the binding
 * serves no asset, when the register is missing or no asset has the lane.
 */
export function legacyBindingAsset(lane: string, register: unknown): string | null {
  if (!isPlainObject(register) || !isPlainObject(register.assets)) return null;
  for (const [asset, lanes] of Object.entries(register.assets)) {
    if (isPlainObject(lanes) && lane in lanes) return asset;
  }
  return null;
}

/** A guard states the value or the absence the writer observed, never both. */
export type FileJsonSetOp<File extends string = string> =
  | FileJsonSetGuardedOp<File>
  | FileJsonSetFirstOp<File>;
interface FileJsonSetBase<File extends string> {
  kind: 'file-json-set'; file: File; pointer: string; value: JsonValue;
}
export interface FileJsonSetGuardedOp<File extends string = string> extends FileJsonSetBase<File> {
  expect: JsonValue; expectAbsent?: never;
}
export interface FileJsonSetFirstOp<File extends string = string> extends FileJsonSetBase<File> {
  expect?: never; expectAbsent: true;
}
export interface FileJsonInsertOp<File extends string = string> {
  kind: 'file-json-insert'; file: File; pointer: string; value: JsonValue;
}
export interface FileJsonDeleteOp<File extends string = string> {
  kind: 'file-json-delete'; file: File; pointer: string; expect: JsonValue;
}
export interface StoreAssetSetOp<Column extends string = string> {
  kind: 'store-asset-set'; asset: string; column: Column; expect: JsonValue; value: JsonValue;
}
export type ChangesetOp = FileJsonSetOp | FileJsonInsertOp | FileJsonDeleteOp | StoreAssetSetOp;
export interface Changeset<Op extends ChangesetOp = ChangesetOp> {
  version: 1; createdAt: string; slug: string; ops: Op[];
}

export type ConfigSource = 'store' | 'file';
export interface ConfigDocumentRead {
  file: string;
  // Recursive JSON types expand excessively through Worker RPC. Readers narrow
  // this untrusted body according to the document they requested.
  body: unknown;
  source: ConfigSource;
  version: number | null;
  updatedAt: string | null;
  updatedBy: string | null;
}
export interface ApplyConfigOpsInput<Op = ChangesetOp> {
  ops: Op[];
  expectVersions?: Record<string, number | null> | null;
  actor: string;
  reason?: string | null;
  slug?: string;
}
export interface ConfigWriteMismatch {
  file?: string; pointer?: string; asset?: string; column?: string;
  expect: unknown; expectAbsent?: true; current: unknown; absent: boolean;
}
export type ApplyConfigOpsResult =
  | { ok: true; applied: number; documents: { file: string; version: number; body: unknown }[] }
  | { ok: false; error: 'store_unavailable'; detail: string }
  | { ok: false; error: 'invalid_changeset'; detail: string }
  | { ok: false; error: 'store_op_not_accepted'; detail: string }
  | { ok: false; error: 'not_seeded'; detail: string; files: string[] }
  | { ok: false; error: 'version_mismatch'; files: { file: string; expected: number | null; observed: number }[] }
  | { ok: false; error: 'expect_mismatch'; mismatches: ConfigWriteMismatch[] };
