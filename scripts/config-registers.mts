// Every list-shaped config register, declared once: which file holds it, the
// JSON pointer of its container, the container's shape, which field identifies
// a row, and what each field may hold. `pnpm generate` writes the
// plain-ESM `config-registers.mjs` and `config-registers.d.mts` beside this
// file; the Tower re-exports the same object through
// `apps/tower/shared/config-registers.ts`, so the browser and the write lane
// validate a row against one declaration.
//
// A declaration licenses `file-json-insert` at the container's append/key
// pointer, `file-json-delete` at one row's pointer, and `file-json-set` at
// `<container>/<row>/<declared field>` only. A register whose `fields` is
// `null` is opaque: rows are added and removed whole and nothing inside them
// may be set. `CONFIG_KNOBS` licenses `file-json-set` at one exact scalar
// pointer each. Adding a register or a knob is this file plus a line in
// config/changesets/README.md.

/** Configuration references have their own spelling rule; the portable
 * contract owns the stricter creation vocabulary. */
import {
  ADSENSE_SITE_PATTERN,
  ASSET_ID_MAX,
  ASSET_ID_RE,
  ASSET_STATUSES,
  ASSET_TYPES,
  CONFIG_ASSET_KEY_SOURCE as ASSET_ID_SOURCE,
  DISPLAY_NAME_MAX,
  DOMAIN_RE,
  POSTHOG_HOSTS,
  POSTHOG_PROJECT_ID_SOURCE,
  SITE_COVER_PATTERN,
  posthogFunnelsRefusal,
} from '../packages/contract/src/configuration.mjs';
import type { JsonValue } from '../packages/contract/src/configuration.mjs';
export type { JsonValue } from '../packages/contract/src/configuration.mjs';
export { ASSET_ID_SOURCE };
import { SEARCH_TERM_MAX_LENGTH, SEARCH_TERM_REASON_MAX_LENGTH } from '../packages/contract/src/search-terms.mjs';
import {
  PRODUCT_USE_GROUPS, PRODUCT_USE_EVENT_MAX_LENGTH, PRODUCT_USE_LABEL_MAX_LENGTH,
  PRODUCT_USE_EVENT_PATTERN,
} from '../packages/contract/src/product-use.mjs';

/** What a field may hold. The type decides the refusal AND the control the
 * Tower renders, so there is no second table mapping one to the other. */
export type FieldType =
  | 'string'
  | 'number'
  | 'integer'
  | 'boolean'
  | 'enum'
  | 'date'
  | 'month'
  | 'url'
  /** A reference to a site from a configuration file (the configuration key
   * spelling, `CONFIG_ASSET_KEY_SOURCE`). */
  | 'asset-id'
  /** A site's own id in the store (`ASSET_ID_RE`) — the `assets` row's key and
   * what every store lane names a site by (`SITE_ROW_FIELDS`). A different
   * spelling rule from `asset-id`, read out in the same words. */
  | 'store-asset-id'
  /** A hostname such as example.com (`DOMAIN_RE`) — no scheme, no path. */
  | 'domain'
  | 'string-list'
  /** A PostHog funnels list, judged whole by `posthogFunnelsRefusal` in the
   * portable configuration contract. */
  | 'posthog-funnels';

export interface RegisterField {
  /** The JSON key inside a row — also the last pointer token of a `file-json-set`. */
  name: string;
  /** The column heading and the input's label. */
  label: string;
  type: FieldType;
  required: boolean;
  /** The hint under the Add form's input and the column heading's hover: a
   * format or an example, label-length. A warning about editing a field is a
   * rule (`readOnly`), never a sentence here. */
  describe: string;
  /** `enum` only — the complete set of accepted values. */
  values?: readonly string[];
  /** `enum` only — what a value reads as on screen. The file keeps the value;
   * a value with no entry here shows as itself. */
  valueLabels?: Readonly<Record<string, string>>;
  /** `number` / `integer` bounds. */
  min?: number;
  max?: number;
  /** `string`-ish limits. */
  maxLength?: number;
  /** A RegExp source the whole value must match. */
  pattern?: string;
  /** Another field of the same row whose value this one takes until it is typed
   * into directly — an Add-form default, never a stored derivation (the file
   * keeps both values, because the equality is a convention, not a rule). */
  defaultFrom?: string;
  /**
   * What a runtime candidate list means for this field. `'closed'` (the
   * default): the values a page supplies are the whole value domain and
   * anything else is refused. `'suggest'`: they are what is already in use,
   * offered as a picker, and a value outside them is a legitimate edit.
   */
  candidates?: 'closed' | 'suggest';
  /**
   * May be set when the row is created and not afterwards — a join key whose
   * rename breaks something no table can show. The editor shows a lock with
   * `fixedFieldLabel`, and the write lane refuses the set too, so a
   * hand-written changeset cannot walk past it. The way to change one is
   * Remove and Add.
   */
  readOnly?: boolean;
  /** A different state than "fixed once added", label-length, for a field no
   * surface here writes. Only meaningful beside `readOnly`. */
  readOnlyReason?: string;
}

/** One "changing X dates Y" pair a register declares. Both names are fields
 * of that register. */
export interface RegisterStamp {
  /** The field whose CHANGE is the decision. */
  when: string;
  /** The date field set to the day the change was applied. */
  field: string;
}

export interface ConfigRegister {
  /** Repo-relative path of the file holding the container. */
  file: string;
  /** RFC-6901 pointer to the container. May carry `{asset}` — see ASSET_PARAM. */
  container: string;
  /** An array of rows, or an object whose keys are the rows. */
  shape: 'array' | 'object';
  /** `object` shape only: what a key must look like. `lane-id` and
   * `proposal-id` key a register by something other than an asset. */
  keyRule?: 'asset-id' | 'lane-id' | 'proposal-id';
  /** `array` shape: the field that identifies a row. Absent or `null` for an object shape. */
  keyField?: string | null;
  /** Further fields no two rows may share. The key field is unique by
   * definition and is not repeated here. */
  unique?: readonly string[];
  /**
   * The row's fields, in column order (the key field first). `null` means the
   * row is OPAQUE: it may be added and removed whole, and nothing inside it may
   * be set through this register.
   */
  fields: readonly RegisterField[] | null;
  /** When set, a row MAY be the bare value of that one field rather than an
   * object wrapping it (a string list; a tracked query with no cluster). */
  scalarField?: string;
  /**
   * The field that names the group a row belongs to, where grouping downstream
   * is an exact string match; a near miss is refused where it is typed
   * (`clusterSpellingRefusal`).
   */
  clusterField?: string;
  /** The file has no empty state for the list: an entry holding `[]` is a
   * config error there, so the last row out takes the asset's whole entry
   * with it, as the first row in filed one. Only for a per-asset list (one
   * with a `holderOf` holder). */
  emptyIsAbsent?: boolean;
  /** This exact per-asset list may be initialized beside another holder field.
   * Its parent must already exist; no arbitrary parent structure is created. */
  addableContainer?: boolean;
  /** First-row Undo removes this list only, preserving a shared holder. */
  seedUndo?: 'list';
  /**
   * Rows carry a claim about another file that no field can check: `enabled`
   * on the panel-refresh roster asserts a live search lane in
   * `config/integrations.json`. The rule is `liveSearchLaneRefusal`; the facts
   * come from whoever holds them.
   */
  requiresLiveSearchLane?: boolean;
  /**
   * Dates a write moves: when a set changes a row's `when` field, the pipeline
   * sets that row's `field` to the day it applied.
   */
  stamps?: readonly RegisterStamp[];
  /** A register an asset is born into and deleted out of. `ADDABLE_CONTAINERS`
   * is derived from it, and a new one here also belongs in the delete's own
   * list of files it clears. */
  assetRegister?: boolean;
  /** The register's name in the UI. */
  label: string;
  /** What one row IS, label-length: the CLI refusal names the register by it
   * and the Tower shows it under the table's title. */
  describe: string;
  /** The README that owns the concept. */
  owner: string;
  /** Where an operator edits it. */
  surface: string;
}

export type ConfigRegisterKey =
  | 'journeys'
  | 'product-use-stages'
  | 'asset-integrations'
  | 'asset-lane'
  | 'asset-counters'
  | 'asset-pull'
  | 'domain-costs'
  | 'recurring-costs'
  | 'value-events'
  | 'value-events-assets'
  | 'ga4-event-params'
  | 'ga4-event-params-assets'
  | 'serp-panel-queries'
  | 'serp-panel-assets'
  | 'search-term-proposals'
  | 'signal-panels'
  | 'task-hub-spokes'
  | 'data-source-catalog'
  | 'entities'
  | 'site-display';

/**
 * What a collector reads for an asset that maps nothing on a lane, as a code
 * the card draws as a chip:
 *
 *  - `google-account-map` — the Google credential's own per-asset map
 *    (`GOOGLE_SIGNAL_ACCOUNTS → properties → <asset> → ga4_property_id /
 *    gsc_site_url`). An install that signed in with Google has no such map, so
 *    it collects nothing until a value is saved. Once every asset the
 *    credential names is mapped here, the collector stops reading that map.
 *  - `domain-match` — the asset's own domain matched against the sites the
 *    central Bing account lists as verified; no match fails loudly.
 *  - `portfolio-market` — the portfolio baseline market, location 2840
 *    (United States) and language `en`. A field left empty takes the baseline.
 *  - `none` — the lane skips this asset and records why (PostHog has no
 *    portfolio-wide project, and a guessed one would read another site's data).
 */
export type LaneFallback = 'google-account-map' | 'domain-match' | 'portfolio-market' | 'none';

/**
 * One data-source lane's mapping fields, and what the collector reads when
 * this asset maps nothing. Only the lanes that have a per-asset mapping
 * appear; every other lane's card renders none.
 */
export interface LaneMapping {
  /** Field names of `asset-lane`, in the order the card renders them. */
  fields: readonly string[];
  /** Structured fields saved as one list value, rendered by their own editor
   * below the scalar fields and not counted as the mapping step. */
  lists?: readonly string[];
  /** What an unmapped lane reads instead. */
  fallback: LaneFallback;
}

/**
 * One scalar setting at one exact pointer, beside a list in a file that is
 * deliberately not wholesale-editable. It carries a whole `RegisterField` so
 * the refusal is worded in one place, shared with every register column.
 */
export interface ConfigKnob {
  /** Repo-relative path of the file holding it. */
  file: string;
  /** The RFC-6901 pointer — exact; nothing above or below it is licensed. */
  pointer: string;
  /** The knob's name in the UI. */
  label: string;
  /** Display unit beside the control; it does not change the stored value. */
  unit: string;
  /** The rule, spelled as a register column is. `name` is the pointer's last
   * reference token, so a refusal names the key the file actually holds. */
  field: RegisterField;
  /** The README that owns the concept. */
  owner: string;
  /** Where an operator edits it. */
  surface: string;
}

export type ConfigKnobKey =
  | 'panel-refresh-window'
  | 'panel-freshness-bar';

export interface KnobMatch {
  key: ConfigKnobKey;
  knob: ConfigKnob;
}

export interface RegisterMatch {
  key: ConfigRegisterKey;
  register: ConfigRegister;
  /** Reference tokens past the container: `[]`, `["3"]`, `["3","domain"]`. */
  rest: string[];
  /** The asset a per-asset container matched. */
  params: { asset?: string };
  /** The container as it appeared in the pointer, `{asset}` already filled. */
  container: string;
}

/** The whole-asset register a per-asset list's entry has to be filed in first. */
export interface RegisterHolder {
  key: ConfigRegisterKey;
  register: ConfigRegister;
  /** The key inside the holder's entry the list lives at (`valueEvents`). */
  field: string;
}

/** A parsed document read by key: an object of unknown shape. */
type Row = { readonly [key: string]: unknown };

/** The token that marks the per-asset hole in a container pointer. A register
 * carrying one is a different collection for every asset. */
export const ASSET_PARAM: string = '{asset}';

/** Data-source lane ids are the catalog's own join keys (`ga4`,
 * `bing-webmaster`) — the shape `data-source-catalog` declares for its `id`
 * column, repeated here as what a key may look like. */
export const LANE_ID_SOURCE: string = '[a-z0-9]+(?:-[a-z0-9]+)*';

/**
 * The registers, keyed by the name a UI passes. Field order is column order,
 * the key field first. `describe` is the one line the CLI prints in a refusal
 * and the Tower shows above the table.
 */
export const CONFIG_REGISTERS: Record<ConfigRegisterKey, ConfigRegister> = {
  // The three per-asset registers the add-asset wizard writes. Opaque on
  // purpose: the wizard composes a whole entry, and no surface edits one field
  // of one through a register. `config/integrations.json` is also freely
  // settable (`SETTABLE_FILES`), which is how an asset's lane status is
  // written; `config/counters.json` is not.
  'asset-integrations': {
    file: 'config/integrations.json',
    container: '/assets',
    shape: 'object',
    keyRule: 'asset-id',
    keyField: null,
    fields: null,
    label: 'Asset data sources',
    describe: "one asset's data sources",
    owner: 'config/integrations.README.md',
    surface: 'Add a product (/assets/new)',
    assetRegister: true,
  },
  // The per-asset lane register the Sources tab edits. One row is one (asset,
  // data source) cell of config/integrations.json: the posture, the reason,
  // and which property / site / scope this asset maps to on that provider.
  //
  // Declared after `asset-integrations`: `rowMatch` (add/remove) takes the
  // first register whose container matches, so a whole-asset insert at
  // `/assets/<asset>` resolves to the holder above; `matchRegister` (set)
  // takes the longest container, so a pointer inside an asset resolves here
  // and is field-checked. `config/integrations.json` is also in
  // `SETTABLE_FILES`; this register is what makes a write to it judged.
  'asset-lane': {
    file: 'config/integrations.json',
    container: `/assets/${ASSET_PARAM}`,
    shape: 'object',
    // Lane ids, not asset ids.
    keyRule: 'lane-id',
    keyField: null,
    label: 'Asset data sources',
    describe: 'one data source on one asset',
    owner: 'config/integrations.README.md',
    surface: "the asset's Data sources tab",
    // `since` means "when this posture was recorded", so it moves with
    // `status` whatever surface the write comes from; a note-only edit moves
    // nothing.
    stamps: [{ when: 'status', field: 'since' }],
    fields: [
      {
        name: 'status',
        label: 'Posture',
        type: 'enum',
        required: true,
        values: ['live', 'degraded', 'needs-setup', 'skipped', 'not-applicable'],
        // Health is observed from collector runs and is never written here.
        describe: 'set up, or skipped with a reason',
      },
      {
        name: 'note',
        label: 'Reason',
        type: 'string',
        // Absent until there is something to say: a new site's sources start
        // with no note, never a blank one this field would refuse on the next
        // write.
        required: false,
        // Shown whole on the Sources tab. A skipped source's note must match
        // /reason/i (config/integrations.README.md).
        maxLength: 90,
        describe: 'one line: why skipped, or what blocks it',
      },
      {
        name: 'ref',
        label: 'Source pointer',
        type: 'string',
        required: false,
        maxLength: 200,
        describe: 'which credential reaches this asset — a convention or placeholder, never a secret',
      },
      {
        name: 'since',
        label: 'Since',
        type: 'date',
        required: true,
        describe: 'when this posture was recorded, YYYY-MM-DD',
      },
      // The mapping fields; `LANE_MAPPING` says which lane shows which.
      {
        name: 'adsenseSite', label: 'AdSense domain', type: 'string', required: false,
        maxLength: 160, pattern: ADSENSE_SITE_PATTERN,
        describe: 'choose a domain listed by the AdSense account',
      },
      {
        name: 'mediavineSiteId', label: 'Mediavine site', type: 'string', required: false,
        maxLength: 160, pattern: '^[A-Za-z0-9+/=_-]+$',
        describe: 'copy the site id from Mediavine',
      },
      {
        name: 'mediavineEnabled', label: 'Automatic Mediavine sync', type: 'boolean', required: false,
        describe: 'collect yesterday at 6:10 a.m. Pacific; disabling preserves saved revenue',
      },
      {
        name: 'revenueHolidayCalendar', label: 'Revenue forecast holiday calendar', type: 'enum', required: false,
        values: ['none', 'US', 'CA', 'US,CA'],
        describe: 'holidays compared with this asset’s traffic',
      },
      {
        name: 'stripeAccountId', label: 'Stripe account', type: 'string', required: false,
        maxLength: 64, pattern: '^acct_[A-Za-z0-9]+$',
        describe: 'the acct_ id from Stripe’s account settings',
      },
      {
        name: 'propertyId',
        label: 'GA4 property id',
        type: 'string',
        required: false,
        maxLength: 20,
        // Digits only. The Data API addresses a property as `properties/<id>`,
        // and pasting that whole string is the mistake this pattern catches.
        pattern: '^[1-9][0-9]{4,14}$',
        describe: 'digits only, e.g. 123456789',
      },
      {
        name: 'siteUrl',
        label: 'Provider site',
        type: 'string',
        required: false,
        maxLength: 253,
        // Search Console accepts a domain property (`sc-domain:example.com`) or
        // a URL-prefix property; Bing Webmaster only ever a URL. One pattern
        // covers both because one field holds both, and the surface's own copy
        // says which form its lane wants.
        pattern: '^(?:sc-domain:[a-z0-9][a-z0-9.-]*\\.[a-z]{2,}|https?://\\S+)$',
        describe: 'use sc-domain:example.com or https://example.com/',
      },
      {
        name: 'locationCode',
        label: 'Location',
        type: 'integer',
        required: false,
        min: 1,
        max: 99999999,
        describe: "DataForSEO's numeric location code — 2840 is the United States, the portfolio baseline",
      },
      {
        name: 'languageCode',
        label: 'Language',
        type: 'enum',
        required: false,
        values: ['en', 'es', 'fr', 'de', 'pt', 'it', 'nl', 'pl'],
        describe: "DataForSEO's language code — 'en' is the portfolio baseline",
      },
      // PostHog
      {
        name: 'host',
        label: 'PostHog region',
        type: 'enum',
        required: false,
        values: [...POSTHOG_HOSTS],
        describe: 'us or eu',
      },
      {
        name: 'projectId',
        label: 'PostHog project id',
        type: 'string',
        required: false,
        maxLength: 12,
        pattern: POSTHOG_PROJECT_ID_SOURCE,
        describe: "the number in the project's URL (us.posthog.com/project/424242), digits only",
      },
      {
        name: 'funnels',
        label: 'Funnels',
        type: 'posthog-funnels',
        required: false,
        // Each step is an event name, optionally pinned to one page path.
        describe: '2 to 10 steps each, in order',
      },
    ],
  },
  'asset-counters': {
    file: 'config/counters.json',
    container: '/assets',
    shape: 'object',
    keyRule: 'asset-id',
    keyField: null,
    fields: null,
    label: 'Asset counter cards',
    describe: "one asset's counter cards",
    owner: 'config/counters.README.md',
    surface: "Add a product, then the asset's Settings tab (Card totals)",
    assetRegister: true,
  },
  'asset-pull': {
    file: 'config/pull.json',
    container: '',
    shape: 'array',
    keyField: 'asset',
    fields: null,
    label: 'Asset metrics endpoints',
    describe: "one asset's own metrics endpoint",
    owner: 'config/pull.README.md',
    surface: "Add a product, then the asset's Settings tab (Fetch from an endpoint)",
    assetRegister: true,
  },

  // The money registers /financials edits.
  'domain-costs': {
    file: 'config/domain-costs.json',
    container: '/domains',
    shape: 'array',
    keyField: 'domain',
    label: 'Domain orders',
    describe: 'one prepaid domain order',
    owner: 'config/domain-costs.README.md',
    surface: '/financials',
    fields: [
      {
        name: 'domain',
        label: 'Domain',
        type: 'string',
        required: true,
        maxLength: 253,
        pattern: '^[a-z0-9][a-z0-9.-]*\\.[a-z]{2,}$',
        describe: 'lowercase, a name not a URL: example.com',
        // The name is what the next registrar export is reconciled against.
        readOnly: true,
      },
      {
        name: 'asset',
        label: 'Asset',
        type: 'asset-id',
        required: true,
        describe: 'the asset that carries the cost',
      },
      {
        name: 'kind',
        label: 'Order',
        type: 'enum',
        required: true,
        values: ['registration', 'renewal', 'transfer'],
        describe: 'what was bought',
      },
      {
        name: 'paidUsd',
        label: 'Paid (USD)',
        type: 'number',
        required: true,
        min: 0,
        // The receipt, because a promo price is the honest figure and the
        // renewal price is not.
        describe: 'as charged on the receipt',
      },
      {
        name: 'paidOn',
        label: 'Paid on',
        type: 'date',
        required: true,
        describe: 'the receipt date',
      },
    ],
  },
  'recurring-costs': {
    file: 'config/recurring-costs.json',
    container: '/costs',
    shape: 'array',
    keyField: 'id',
    label: 'Recurring costs',
    describe: 'one unmetered subscription, booked every month it runs',
    owner: 'config/recurring-costs.README.md',
    surface: '/financials',
    fields: [
      {
        name: 'id',
        label: 'Id',
        type: 'string',
        required: true,
        maxLength: 64,
        pattern: '^[a-z0-9]+(?:-[a-z0-9]+)*$',
        describe: 'lowercase-with-dashes: claude-code',
        // Part of the ledger's idempotency key: a rename would book every
        // month already booked again under the new one.
        readOnly: true,
      },
      { name: 'label', label: 'Label', type: 'string', required: true, maxLength: 80, describe: 'what the charge is called on the statement' },
      {
        name: 'asset',
        label: 'Asset',
        type: 'asset-id',
        required: true,
        describe: 'who carries it — the OS for anything portfolio-wide',
      },
      {
        name: 'family',
        label: 'Family',
        type: 'enum',
        required: true,
        values: ['inference', 'api', 'infra', 'operator', 'os-overhead'],
        // The values are the ledger's CHECK constraint on cost families.
        describe: 'the ledger group it books under',
      },
      {
        name: 'amountUsdPerMonth',
        label: 'USD / month',
        type: 'number',
        required: true,
        min: 0,
        describe: 'the recurring charge',
        // Every month already booked was booked at this figure, and
        // cost-import refuses a replay whose amount moved
        // (`conflicting_replay`). A price change is this row's To, then Add.
        readOnly: true,
      },
      { name: 'from', label: 'From', type: 'month', required: true, describe: 'first month to book, YYYY-MM' },
      {
        name: 'to',
        label: 'To',
        type: 'month',
        required: false,
        describe: 'last month to book, YYYY-MM',
      },
      { name: 'note', label: 'Note', type: 'string', required: false, maxLength: 400, describe: "copied onto each month's cost" },
    ],
  },

  // The two GA4 declarations an asset's Sources tab edits. Both are per-asset
  // string lists, so both are scalar registers: a row is the string itself.
  //
  // Each is declared twice. The list register reaches
  // `/assets/<asset>/valueEvents`, which only exists once that asset has an
  // entry, and a pointer never creates structure — so the opaque `-assets`
  // register beside it files the holder. The holder is declared first so a
  // refusal names the whole-asset pointer before the deeper one; which
  // register owns a pointer is decided by the longest matching container.
  //
  // Both holders are asset registers, so a deleted asset takes its
  // declarations with it. They are not written on Create: an entry holding
  // `[]` is a claim ("this asset declares no value events") nobody has made.
  'value-events-assets': {
    file: 'config/value-events.json',
    container: '/assets',
    shape: 'object',
    keyRule: 'asset-id',
    keyField: null,
    fields: null,
    label: 'Assets declaring value events',
    describe: "one asset's value-event declaration, holding its list",
    owner: 'config/value-events.README.md',
    surface: "the asset's Data sources tab",
    assetRegister: true,
  },
  'value-events': {
    file: 'config/value-events.json',
    container: `/assets/${ASSET_PARAM}/valueEvents`,
    shape: 'array',
    keyField: 'event',
    scalarField: 'event',
    addableContainer: true,
    label: 'Value events',
    describe: 'one GA4 event this asset calls a value event',
    owner: 'config/value-events.README.md',
    surface: "the asset's Data sources tab",
    fields: [
      {
        name: 'event',
        label: 'GA4 event',
        type: 'string',
        required: true,
        maxLength: 40,
        pattern: '^[A-Za-z][A-Za-z0-9_]*$',
        describe: 'verbatim as the asset emits it (calculation_complete, never "Calculation complete")',
      },
    ],
  },
  'journeys': {
    file: 'config/value-events.json', container: `/assets/${ASSET_PARAM}/journeys`,
    shape: 'array', keyField: 'id', addableContainer: true, seedUndo: 'list',
    label: 'Journeys', describe: 'versioned ordered user journeys',
    owner: 'config/value-events.README.md', surface: "the asset's Journeys tab", fields: null,
  },
  'product-use-stages': {
    file: 'config/value-events.json',
    container: `/assets/${ASSET_PARAM}/productUseStages`,
    shape: 'array',
    keyField: 'eventName',
    addableContainer: true,
    seedUndo: 'list',
    label: 'Product use stages',
    describe: 'saved event counts shown in Product use',
    owner: 'config/value-events.README.md',
    surface: "the asset's Data sources tab",
    fields: [
      { name: 'eventName', label: 'GA4 event', type: 'string', required: true,
        maxLength: PRODUCT_USE_EVENT_MAX_LENGTH, pattern: PRODUCT_USE_EVENT_PATTERN, describe: 'the saved event name' },
      { name: 'label', label: 'Label', type: 'string', required: true,
        maxLength: PRODUCT_USE_LABEL_MAX_LENGTH, describe: 'the stage heading' },
      { name: 'group', label: 'Group', type: 'enum', required: true,
        values: PRODUCT_USE_GROUPS, describe: 'the display group' },
      { name: 'compareTo', label: 'Compare to event', type: 'string', required: false,
        maxLength: PRODUCT_USE_EVENT_MAX_LENGTH, pattern: PRODUCT_USE_EVENT_PATTERN, describe: 'another declared event volume' },
      { name: 'comparisonLabel', label: 'Comparison label', type: 'string', required: false,
        maxLength: PRODUCT_USE_LABEL_MAX_LENGTH, describe: 'the independent-volume comparison heading' },
    ],
  },
  'ga4-event-params-assets': {
    file: 'config/ga4-custom-dimensions.json',
    container: '/assets',
    shape: 'object',
    keyRule: 'asset-id',
    keyField: null,
    fields: null,
    label: 'Assets with registered dimensions',
    describe: "one asset's registered-dimension declaration, holding its list",
    owner: 'config/ga4-custom-dimensions.README.md',
    surface: "the asset's Data sources tab",
    assetRegister: true,
  },
  'ga4-event-params': {
    file: 'config/ga4-custom-dimensions.json',
    container: `/assets/${ASSET_PARAM}/eventParams`,
    shape: 'array',
    keyField: 'param',
    scalarField: 'param',
    label: 'Registered event parameters',
    describe: 'a parameter registered as a GA4 custom dimension',
    owner: 'config/ga4-custom-dimensions.README.md',
    surface: "the asset's Data sources tab",
    fields: [
      {
        name: 'param',
        label: 'Parameter',
        type: 'string',
        required: true,
        maxLength: 40,
        pattern: '^[A-Za-z][A-Za-z0-9_]*$',
        // As the emitter names it, never as the Data API addresses it
        // (customEvent:message).
        describe: 'as the asset sends it, e.g. message',
      },
    ],
  },

  // The two tracked-panel registers an asset's Settings tab edits. Both
  // `/assets` containers are asset registers: the Settings tab's Delete
  // removes an asset from them, and the add-asset wizard files the roster row
  // because config/signal-panels.README.md makes membership an invariant.
  'serp-panel-assets': {
    file: 'config/serp-panel.json',
    container: '/assets',
    shape: 'object',
    keyRule: 'asset-id',
    keyField: null,
    fields: null,
    label: 'Assets buying a tracked panel',
    describe: "one asset's tracked-query panel, holding its terms",
    owner: 'config/serp-panel.README.md',
    surface: "the asset's Settings tab",
    assetRegister: true,
  },
  'serp-panel-queries': {
    file: 'config/serp-panel.json',
    container: `/assets/${ASSET_PARAM}/queries`,
    shape: 'array',
    keyField: 'query',
    // An entry may be a bare string or `{query, label}`, in any mix
    // (config/serp-panel.README.md). A row with no label writes the string.
    scalarField: 'query',
    // Grouping is an exact string match on the stored label, and the collector
    // refuses two spellings as `config_invalid` for the whole asset;
    // `clusterSpellingRefusal` catches it where it is typed.
    clusterField: 'label',
    // The one list with no empty state: `queries: []` fails that asset's run
    // (config/serp-panel.README.md), while an absent asset is skipped silently
    // — so the last term out takes the whole entry with it. The GA4 lists
    // beside it keep their `[]`.
    emptyIsAbsent: true,
    label: 'Tracked queries',
    describe: 'one tracked term, and the bet it measures',
    owner: 'config/serp-panel.README.md',
    surface: "the asset's Settings tab",
    fields: [
      {
        name: 'query',
        label: 'Query',
        type: 'string',
        required: true,
        maxLength: SEARCH_TERM_MAX_LENGTH,
        describe: 'verbatim, as a searcher types it',
      },
      {
        name: 'label',
        label: 'Bet',
        type: 'string',
        required: false,
        maxLength: 60,
        // Naming a new bet is a legitimate edit, so the labels in use are
        // offered, never required.
        candidates: 'suggest',
        describe: 'the bet this term counts toward',
      },
      {
        name: 'until',
        label: 'End date',
        type: 'date',
        required: false,
        describe: 'the last day it is tracked; blank for no end',
      },
    ],
  },
  // Keyed by a generated id rather than listed, so answering one proposal
  // never renumbers another, and removing an asset can clear all of its own in
  // one changeset. Every field is fixed: the owner accepts or declines what
  // was proposed. Addable: a store seeded before proposals existed holds no
  // `/proposals`, and the first one inserts the whole map.
  'search-term-proposals': {
    file: 'config/serp-panel.json',
    container: '/proposals',
    shape: 'object',
    keyRule: 'proposal-id',
    keyField: null,
    addableContainer: true,
    label: 'Proposed search terms',
    describe: 'one set of search terms waiting for the owner to accept or decline',
    owner: 'config/serp-panel.README.md',
    surface: "the asset's Settings tab",
    fields: [
      {
        name: 'asset',
        label: 'Asset',
        type: 'asset-id',
        required: true,
        readOnly: true,
        describe: 'the asset that would track the terms',
      },
      {
        name: 'terms',
        label: 'Terms',
        type: 'string-list',
        required: true,
        readOnly: true,
        describe: 'the searches, verbatim',
      },
      {
        name: 'reason',
        label: 'Reason',
        type: 'string',
        required: true,
        maxLength: SEARCH_TERM_REASON_MAX_LENGTH,
        readOnly: true,
        describe: 'the decision the rankings would inform',
      },
      {
        name: 'until',
        label: 'End date',
        type: 'date',
        required: false,
        describe: 'the last day the terms are tracked; absent for no end',
      },
      {
        name: 'proposedAt',
        label: 'Proposed',
        type: 'string',
        required: true,
        maxLength: 30,
        readOnly: true,
        describe: 'the instant it was proposed',
      },
    ],
  },
  'signal-panels': {
    file: 'config/signal-panels.json',
    container: '/assets',
    shape: 'object',
    keyRule: 'asset-id',
    keyField: null,
    label: 'Panel refresh roster',
    describe: 'whether an asset stays on the standing panel-refresh cadence',
    owner: 'config/signal-panels.README.md',
    surface: "the asset's Settings tab",
    assetRegister: true,
    // The fact this rule turns on lives in another file; the rule is
    // `liveSearchLaneRefusal`, and the lane statuses are supplied by whoever
    // holds them — the Settings tab from the asset's payload, the apply pipeline
    // from config/integrations.json.
    requiresLiveSearchLane: true,
    // `since` means "when the decision was taken" and `enabled` is the
    // decision, so the date moves with it whatever surface the write comes
    // from.
    stamps: [{ when: 'enabled', field: 'since' }],
    fields: [
      {
        name: 'enabled',
        label: 'Daily refresh',
        type: 'boolean',
        required: true,
        describe: 'rebuilt daily at no provider cost',
      },
      {
        name: 'reason',
        label: 'Reason',
        type: 'enum',
        required: true,
        values: ['live-lanes', 'no-lane-yet', 'not-applicable'],
        valueLabels: {
          'live-lanes': 'Search source live',
          'no-lane-yet': 'No search source yet',
          'not-applicable': "Doesn't apply",
        },
        describe: 'why it is on or off',
      },
      // A stored row that still carries a `note` keeps it on disk; nothing
      // renders it, and a whole-row write drops it (`storedRow` keeps declared
      // fields only).
      {
        name: 'task',
        label: 'Task',
        type: 'string',
        required: false,
        maxLength: 40,
        pattern: '^[a-z]{2,8}-[a-z0-9]+(?:\\.[0-9]+)*$',
        describe: 'the id of the task that tracks this decision',
      },
      { name: 'since', label: 'Since', type: 'date', required: false, describe: 'when the decision was taken, YYYY-MM-DD' },
    ],
  },

  // The two Settings registers.
  'task-hub-spokes': {
    file: 'config/beads.json',
    container: '/spokes',
    shape: 'array',
    keyField: 'asset',
    // Two projects sharing a prefix make every task id ambiguous; two sharing
    // a database merge two backlogs into one board.
    unique: ['prefix', 'database'],
    label: 'Task projects',
    // Adding a row does not create its Ntasks project; that is a step in Ntasks.
    describe: 'one task project per asset',
    owner: 'config/beads.README.md',
    surface: '/settings',
    fields: [
      { name: 'asset', label: 'Asset', type: 'asset-id', required: true, describe: 'the asset this project belongs to' },
      {
        name: 'prefix',
        label: 'Task prefix',
        type: 'string',
        required: true,
        maxLength: 8,
        pattern: '^[a-z]{2,8}$',
        describe: '2–8 lowercase letters, e.g. demo',
      },
      {
        name: 'database',
        label: 'Database',
        type: 'string',
        required: true,
        maxLength: 32,
        pattern: '^[a-z][a-z0-9_]*$',
        // `bd` derives the database from the prefix unless told otherwise.
        defaultFrom: 'prefix',
        describe: 'start with a lowercase letter; use lowercase letters, digits or underscores',
      },
      { name: 'repo', label: 'Repository', type: 'string', required: false, maxLength: 200,
        readOnly: true, readOnlyReason: 'Repository access is linked on the machine running the local service.',
        describe: 'legacy checkout metadata; not used for execution' },
    ],
  },

  // The product's data-source catalog, not a setting. A row only works if the
  // ingest worker has a collector for its `id`, and `scope`, `layer` and
  // `credential` describe how that collector behaves, so no field is settable
  // and no screen edits the table. The register stays declared because a
  // product update that adds or retires a source reaches an existing
  // installation as a changeset, and inserts and deletes are licensed by a
  // register row.
  'data-source-catalog': {
    file: 'config/integrations.json',
    container: '/catalog',
    shape: 'array',
    keyField: 'id',
    label: 'Data-source catalog',
    describe: 'one data source the product can collect',
    owner: 'config/integrations.README.md',
    surface: 'none — it ships with NoticeOS and changes with a product update',
    fields: [
      {
        name: 'id',
        label: 'Id',
        type: 'string',
        required: true,
        maxLength: 40,
        pattern: '^[a-z0-9]+(?:-[a-z0-9]+)*$',
        describe: 'lowercase-with-dashes: bing-webmaster',
        // Every site entry in this file and every collector in the ingest
        // worker names this data source by this id.
        readOnly: true,
      },
      { name: 'label', label: 'Label', type: 'string', required: true, maxLength: 80, describe: 'what the product calls it', readOnly: true },
      {
        name: 'scope',
        label: 'Scope',
        type: 'enum',
        required: true,
        values: ['property', 'portfolio', 'both'],
        describe: 'whether it collects for an asset, for the OS, or both',
        readOnly: true,
      },
      {
        name: 'layer',
        label: 'Layer',
        type: 'enum',
        required: true,
        values: ['os', 'provider', 'property'],
        // A red row in one layer explains the red rows under it
        // (config/integrations.README.md).
        describe: 'whose failure a red cell reports',
        readOnly: true,
      },
      {
        name: 'credential',
        label: 'Credential',
        type: 'enum',
        required: true,
        values: ['shared', 'per-property'],
        describe: 'whether one credential can serve more than one asset',
        readOnly: true,
      },
      // A stored copy that still carries the retired prose fields drops them
      // with a `file-json-delete` licensed by `RETIRED_KEYS`
      // (`config-documents.mjs`), never by declaring them here again.
      { name: 'docRef', label: 'Doc', type: 'string', required: true, maxLength: 200, describe: 'the doc section that explains it', readOnly: true },
    ],
  },

  // Which legal entity owns an asset, in one place. The edge is stored once,
  // on the entity: an asset's owner is read back out of these lists, and
  // config/integrations.json `/assets` is opaque, so the asset side has
  // nowhere to hold it.
  //
  // `assets` is optional and both empty states are real (no key: owns nothing
  // yet; `[]`: the last asset moved away), so no `emptyIsAbsent`. An asset
  // belongs to at most one entity, and no field of one row can see another,
  // so the surfaces enforce it: /settings refuses a list claiming an asset
  // another row claims, and the asset's Identity card moves it in one change.
  entities: {
    file: 'config/entities.json',
    container: '/entities',
    shape: 'array',
    keyField: 'slug',
    label: 'Entities',
    describe: 'one legal entity, and the assets it owns',
    owner: 'config/entities.README.md',
    surface: '/settings',
    fields: [
      {
        name: 'slug',
        label: 'Id',
        type: 'string',
        required: true,
        maxLength: 40,
        pattern: '^[a-z0-9]+(?:-[a-z0-9]+)*$',
        describe: 'lowercase-with-dashes: acme-holdings',
        // The id every record already written names it by; a rename would
        // re-label history. A different legal person is a new row.
        readOnly: true,
      },
      {
        name: 'name',
        label: 'Name',
        type: 'string',
        required: true,
        maxLength: 80,
        describe: 'as on its paperwork',
      },
      {
        name: 'form',
        label: 'Legal form',
        type: 'string',
        required: false,
        maxLength: 40,
        // Not an enum: legal forms differ by country. Blank is a real state
        // (paperwork pending).
        describe: 'as the paperwork spells it: LLC, Ltd, sole proprietor',
      },
      {
        name: 'jurisdiction',
        label: 'Registered in',
        type: 'string',
        required: false,
        maxLength: 40,
        describe: 'where it is registered: US-DE, Poland',
      },
      {
        name: 'assets',
        label: 'Assets',
        type: 'string-list',
        required: false,
        describe: 'the asset ids this entity owns',
      },
    ],
  },
  // Where each site shows, and the icon addresses that replace the ones read
  // from its pages. A switch key is a switch the operator set; an absent key
  // follows the site's stage (`siteShownOn`, apps/tower/shared/site-display.ts),
  // so a lifecycle move never rewrites a hand-set switch. An icon address wins
  // over the read one on every surface (apps/tower/worker/site-icons.ts).
  // Addable: a store seeded before this map existed has no `/sites`, and the
  // first save inserts the whole map.
  'site-display': {
    file: 'config/tower.json',
    container: '/sites',
    shape: 'object',
    keyRule: 'asset-id',
    keyField: null,
    addableContainer: true,
    label: 'Where each asset shows',
    describe: 'where one asset shows and the cover and icons it uses',
    owner: 'config/tower.README.md',
    surface: "Portfolio → Arrange, Settings → Assets, and the asset's Settings tab (Identity, Where it shows)",
    fields: [
      {
        name: 'assetType', label: 'Product type', type: 'enum', required: false,
        values: ASSET_TYPES,
        describe: 'website (marketing/landing), web app (SaaS), or mobile app; defaults to website',
      },
      {
        name: 'list',
        label: 'Home and Portfolio',
        type: 'boolean',
        required: false,
        describe: "a row on Home and on the Portfolio page",
      },
      {
        name: 'tv',
        label: 'TV',
        type: 'boolean',
        required: false,
        describe: 'asset rows and counts on the TV',
      },
      {
        name: 'work',
        label: 'Work in TV Portfolio',
        type: 'boolean',
        required: false,
        describe: 'the asset’s Work widget in the TV Portfolio',
      },
      {
        name: 'cover',
        label: 'Cover',
        type: 'string',
        required: false,
        pattern: SITE_COVER_PATTERN,
        describe: 'pattern or a saved image’s lowercase SHA-256 digest. Omit to follow the website image',
      },
      // The same ceiling the store keeps on a read icon address (migration 0017).
      {
        name: 'lightIcon',
        label: 'Light icon',
        type: 'url',
        required: false,
        maxLength: 2048,
        describe: 'drawn on light screens in place of the one read',
      },
      {
        name: 'darkIcon',
        label: 'Dark icon',
        type: 'url',
        required: false,
        maxLength: 2048,
        describe: 'drawn on dark screens and the TV in place of the one read',
      },
    ],
  },
};

/** When a save here reaches the collectors, as a code the card draws as a
 * chip: `next-run` when this deployment read the document from the store
 * (every collector run re-reads it), `after-restart` when it is still on the
 * compiled-in copy. */
export type LaneMappingTiming = 'next-run' | 'after-restart';

/** The one true answer, given where this deployment read the file.
 * `source` is `'store'` or `'file'`, straight off `GET /api/config`; null
 * when the deployment did not say, which the card draws as no chip. */
export function laneMappingTiming(source: 'store' | 'file' | undefined): LaneMappingTiming | null {
  if (source === undefined) return null;
  return source === 'store' ? 'next-run' : 'after-restart';
}

/** The chip for each timing — a state, not the sentence above. */
export const LANE_MAPPING_TIMING_LABEL: Readonly<Record<LaneMappingTiming, string>> = {
  'next-run': 'Applies on the next run',
  'after-restart': 'Applies after a restart',
};

/** The chip for each fallback, beside a lane nothing is mapped on. A mapped
 * lane wears `LANE_MAPPED_LABEL` instead. */
export const LANE_FALLBACK_LABEL: Readonly<Record<LaneFallback, string>> = {
  'google-account-map': 'Using the Google account map',
  'domain-match': 'Matching the asset’s domain',
  'portfolio-market': 'Using the US · English default',
  none: 'Not collected until mapped',
};

export const LANE_MAPPED_LABEL: string = 'Mapped here';

/**
 * Which mapping fields each lane has, and what the collector reads when this
 * asset maps nothing. `asset-lane` declares every field a lane cell may hold;
 * no lane holds all of them. Kept beside the declaration so the fields a card
 * renders and the fields the write lane judges cannot drift. Saving a mapping
 * steers what the OS asks for, never what the provider holds.
 */
export const LANE_MAPPING: Record<string, LaneMapping | undefined> = {
  ga4: { fields: ['propertyId'], fallback: 'google-account-map' },
  gsc: { fields: ['siteUrl'], fallback: 'google-account-map' },
  'bing-webmaster': { fields: ['siteUrl'], fallback: 'domain-match' },
  // A field left empty takes the baseline, so either one is this asset's own.
  dataforseo: { fields: ['locationCode', 'languageCode'], fallback: 'portfolio-market' },
  posthog: {
    fields: ['host', 'projectId'],
    // Optional: an asset with no funnels still archives the other families.
    lists: ['funnels'],
    fallback: 'none',
  },
  // One Stripe key reads one account, so a site earns from Stripe only once
  // it names that account here.
  subscriptions: { fields: ['stripeAccountId'], fallback: 'none' },
  adsense: { fields: ['adsenseSite'], fallback: 'none' },
};

export const OPERATOR_LANE_STATES: readonly string[] = ['needs-setup', 'skipped'];

/**
 * The top-level `updated` a config file states about itself. Nothing reads
 * it, so a Tower write would leave it stale; `applyDocumentOps` refreshes it
 * for every entry point at once. It refreshes and never invents: a document
 * with no such pointer gains nothing.
 */
export const DOCUMENT_STAMPS: Readonly<Record<string, string>> = {
  'config/integrations.json': '/updated',
  'config/signal-panels.json': '/updated',
};

/** The pointer a write refreshes in this file, or `null`. */
export function documentStamp(file: string): string | null {
  return DOCUMENT_STAMPS[file] ?? null;
}

/**
 * A register's `stamps`, or `[]`. A rule of the pipeline rather than a second
 * op the browser sends, so the date follows the write wherever it comes from
 * and CollectionEditor's one-changeset-per-cell contract is untouched.
 */
export function registerStamps(register: ConfigRegister): readonly RegisterStamp[] {
  return register.stamps ?? [];
}

/**
 * The scalar knobs, one exact pointer each. A knob licenses `file-json-set`
 * at that pointer and nowhere else — `/refresh` is refused, and so is
 * anything below it — and carries the same `RegisterField` a register column
 * does, so `fieldRefusal` judges it with the identical sentence. Widening
 * `SETTABLE_FILES` instead would license rewriting every roster note.
 */
export const CONFIG_KNOBS: Record<ConfigKnobKey, ConfigKnob> = {
  // A performance bound, not a correctness one: history outside the window
  // stays on disk and in the downloads manifest, and a refresh pass makes no
  // provider calls. It must stay at or above the freshness bar.
  'panel-refresh-window': {
    file: 'config/signal-panels.json',
    pointer: '/refresh/windowDays',
    label: 'Panel history window',
    unit: 'Days',
    owner: 'config/signal-panels.README.md',
    surface: '/settings',
    field: {
      name: 'windowDays',
      label: 'Panel history window',
      type: 'integer',
      required: true,
      min: 1,
      max: 365,
      describe: 'days of history each refresh reads',
    },
  },
  // Every asset regrades itself against the new bar on the next pass. The
  // history window has to cover it, or a source can never be graded fresh.
  'panel-freshness-bar': {
    file: 'config/signal-panels.json',
    pointer: '/refresh/freshnessMaxAgeDays',
    label: 'Panel freshness bar',
    unit: 'Days',
    owner: 'config/signal-panels.README.md',
    surface: '/settings',
    field: {
      name: 'freshnessMaxAgeDays',
      label: 'Panel freshness bar',
      type: 'integer',
      required: true,
      min: 1,
      max: 365,
      describe: 'how old a source may get before it reads stale',
    },
  },
};

/**
 * The files a `file-json-set` may edit at any pointer. Deliberately not
 * "every file with a register": these four are wholesale editable because
 * their whole contents are settings the Tower renders as knobs.
 * `config/integrations.json` is in both lists, which is how an asset's lane
 * status is written while its catalog rows are field-validated.
 */
export const SETTABLE_FILES: readonly string[] = [
  'config/constants.json',
  'config/pull.json',
  'config/integrations.json',
  'config/tower.json',
];

// ── derived views ───────────────────────────────────────────────────────────

/** `[key, register]` for every declaration, in file order. */
export function registerEntries(): [ConfigRegisterKey, ConfigRegister][] {
  return Object.entries(CONFIG_REGISTERS) as [ConfigRegisterKey, ConfigRegister][];
}

/** Every register declared for one file, in declaration order. */
export function registersForFile(file: string): [ConfigRegisterKey, ConfigRegister][] {
  return registerEntries().filter(([, r]) => r.file === file);
}

/** Every file any register names — the add/remove boundary. */
export function registerFiles(): string[] {
  return [...new Set(registerEntries().map(([, r]) => r.file))];
}

/** `[key, knob]` for every scalar knob, in declaration order. */
export function knobEntries(): [ConfigKnobKey, ConfigKnob][] {
  return Object.entries(CONFIG_KNOBS) as [ConfigKnobKey, ConfigKnob][];
}

/** Every knob declared for one file, in declaration order. */
export function knobsForFile(file: string): [ConfigKnobKey, ConfigKnob][] {
  return knobEntries().filter(([, k]) => k.file === file);
}

/** The knob a pointer is, or null. Exact match only: `/refresh/windowDays`
 * is settable, `/refresh` is not. */
export function matchKnob(file: string, pointer: string): KnobMatch | null {
  if (typeof pointer !== 'string') return null;
  for (const [key, knob] of knobsForFile(file)) {
    if (knob.pointer === pointer) return { key, knob };
  }
  return null;
}

/** Escape a literal for embedding in a RegExp source. */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The container pointer with `{asset}` filled in. Throws when a per-asset
 * register is asked for a container without one. */
export function resolveContainer(register: ConfigRegister, params: { asset?: string } = {}): string {
  if (!register.container.includes(ASSET_PARAM)) return register.container;
  const asset = params.asset;
  if (typeof asset !== 'string' || !new RegExp(`^${ASSET_ID_SOURCE}$`).test(asset)) {
    throw new Error(`register container ${register.container} needs an asset id, got ${JSON.stringify(asset)}`);
  }
  return register.container.split(ASSET_PARAM).join(asset);
}

/** A RegExp matching this register's container at the START of a pointer, with
 * the asset (when the register has one) as capture group 1. */
export function containerRegExp(register: ConfigRegister): RegExp {
  const source = register.container
    .split(ASSET_PARAM)
    .map(escapeRegExp)
    .join(`(${ASSET_ID_SOURCE})`);
  return new RegExp(`^${source}(?=/|$)`);
}

/**
 * Which register (if any) owns a pointer in a file, and what is left of the
 * pointer past its container.
 *
 * `rest` is the remaining reference tokens: `[]` for the container itself,
 * `['3']` for a row, `['3','domain']` for one field of a row. `params` carries
 * the asset a per-asset container matched.
 */
export function matchRegister(file: string, pointer: string): RegisterMatch | null {
  if (typeof pointer !== 'string') return null;
  let best: RegisterMatch | null = null;
  for (const [key, register] of registersForFile(file)) {
    const m = containerRegExp(register).exec(pointer);
    if (m === null) continue;
    // Longest container wins, never declaration order: a pointer inside a
    // per-asset list belongs to the list, not to the `/assets` holder that
    // also matches.
    if (best === null || m[0].length > best.container.length) {
      const tail = pointer.slice(m[0].length);
      best = {
        key,
        register,
        rest: tail === '' ? [] : tail.slice(1).split('/'),
        params: m[1] === undefined ? {} : { asset: m[1] },
        container: m[0],
      };
    }
  }
  return best;
}

/**
 * The register that files this per-asset list's holder entry, and the key the
 * list lives at inside it — or `null` for a register that needs no holder.
 *
 * A pointer never creates structure, so a surface adding the first row of
 * `/assets/<asset>/valueEvents` files `{ valueEvents: [row] }` at
 * `/assets/<asset>` instead: one op, and one delete reverses it. Derived: a
 * per-asset list's container is always `<holder container>/{asset}/<field>`.
 */
export function holderOf(register: ConfigRegister): RegisterHolder | null {
  const parts = register.container.split(`/${ASSET_PARAM}/`);
  if (parts.length !== 2 || parts[1] === '' || parts[1]!.includes('/')) return null;
  const [container, field] = parts as [string, string];
  for (const [key, holder] of registersForFile(register.file)) {
    if (holder.container === container && holder.shape === 'object') {
      return { key, register: holder, field };
    }
  }
  return null;
}

/** The one field declaration a name resolves to, or null. */
export function fieldOf(register: ConfigRegister, name: string): RegisterField | null {
  return register.fields?.find((f) => f.name === name) ?? null;
}

/** What an object register's key must look like, by `keyRule`. */
const KEY_RULE_SOURCE: Readonly<Record<string, string>> = {
  'asset-id': ASSET_ID_SOURCE, 'lane-id': LANE_ID_SOURCE,
  // A generated id, in the same lowercase dashed spelling.
  'proposal-id': LANE_ID_SOURCE,
};

/** Is this reference token a legal ROW address in this register's container? */
export function isRowToken(register: ConfigRegister, token: string): boolean {
  if (register.shape === 'array') return /^\d+$/.test(token);
  const source = KEY_RULE_SOURCE[register.keyRule as string] ?? ASSET_ID_SOURCE;
  return new RegExp(`^${source}$`).test(token);
}

/**
 * May an insert into this array name a position? Every array register whose
 * rows have declared fields may, which is what lets an undo of a delete put
 * the row back where it was. The one opaque array (`config/pull.json`) may
 * not: nothing reads its rows' position. An index past the end of the list
 * is refused rather than quietly appending.
 */
export function positionedInsert(register: ConfigRegister): boolean {
  return register.shape === 'array' && register.fields !== null;
}

/** How a refusal spells where an entry may be added / removed. Quoting follows
 * the shape: an array append is a literal token and reads as one. */
export function legalRowPointer(register: ConfigRegister, kind: string): string {
  const container = register.container.split(ASSET_PARAM).join('<asset-id>');
  if (register.shape === 'object') return `${container}/<${register.keyRule ?? 'asset-id'}>`;
  if (kind === 'file-json-insert') {
    const append = JSON.stringify(`${container}/-`);
    return positionedInsert(register) ? `${append} or ${container}/<index>` : append;
  }
  return `${container}/<index>`;
}

// ── field validation, the one place a row's shape is decided ────────────────

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-(?:0[1-9]|1[0-2])$/;

/** A `YYYY-MM-DD` calendar date that exists (2026-02-30 parses and is not a date). */
export function isCalendarDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** The name a person reads for a field: its label, or its key only where a
 * declaration carries no label. */
function fieldLabel(field: Pick<RegisterField, 'name' | 'label'>): string {
  return typeof field.label === 'string' && field.label.trim() !== '' ? field.label : field.name;
}

/**
 * Check one value against one field declaration: `null` when it is fine, or
 * the rule it broke as a sentence naming the field by its label — the same
 * sentence the CLI prints, the lane returns in a 422 and the Tower shows
 * under the input.
 */
export function fieldRefusal(field: RegisterField, value: unknown): string | null {
  const label = fieldLabel(field);
  if (value === undefined || value === null) {
    return field.required ? `${label} is required` : null;
  }
  switch (field.type) {
    case 'string':
    case 'url':
    case 'date':
    case 'month':
    case 'asset-id':
    case 'store-asset-id':
    case 'domain':
    case 'enum': {
      if (typeof value !== 'string') return `${label} must be a string`;
      if (value.trim() === '') {
        return field.required ? `${label} is required` : `${label} must not be blank`;
      }
      if (field.maxLength !== undefined && value.length > field.maxLength) {
        return `${label} must be ${field.maxLength} characters or fewer`;
      }
      if (field.type === 'enum' && !field.values!.includes(value)) {
        return `${label} must be one of ${field.values!.join(' | ')}`;
      }
      if (field.type === 'date' && !isCalendarDate(value)) return `${label} must be a date, YYYY-MM-DD`;
      if (field.type === 'month' && !MONTH_RE.test(value)) return `${label} must be a month, YYYY-MM`;
      if (field.type === 'asset-id' && !new RegExp(`^${ASSET_ID_SOURCE}$`).test(value)) {
        return `${label} must be an asset id`;
      }
      if (field.type === 'store-asset-id' && !ASSET_ID_RE.test(value)) return `${label} must be an asset id`;
      if (field.type === 'domain' && !DOMAIN_RE.test(value)) {
        return `${label} must be a hostname such as example.com`;
      }
      if (field.type === 'url' && !/^https?:\/\/\S+$/.test(value)) {
        return `${label} must be an http or https URL`;
      }
      if (field.pattern !== undefined && !new RegExp(field.pattern).test(value)) {
        return `${label}: ${field.describe}`;
      }
      return null;
    }
    case 'number':
    case 'integer': {
      if (typeof value !== 'number' || !Number.isFinite(value)) return `${label} must be a number`;
      if (field.type === 'integer' && !Number.isInteger(value)) return `${label} must be a whole number`;
      if (field.min !== undefined && value < field.min) return `${label} must be at least ${field.min}`;
      if (field.max !== undefined && value > field.max) return `${label} must be at most ${field.max}`;
      return null;
    }
    case 'boolean':
      return typeof value === 'boolean' ? null : `${label} must be true or false`;
    case 'posthog-funnels':
      // Its rule lives in the portable contract so the collector refuses
      // exactly what this refuses.
      return posthogFunnelsRefusal(value, label);
    case 'string-list': {
      if (!Array.isArray(value)) return `${label} must be a list of strings`;
      if (value.some((v) => typeof v !== 'string' || v.trim() === '')) {
        return `${label} must be a list of non-blank strings`;
      }
      return null;
    }
    default:
      return `${label} has an unknown field type ${JSON.stringify(field.type)}`;
  }
}

/** The fields of a site's row in the store. */
export type SiteRowField = 'id' | 'displayName' | 'domain' | 'status' | 'senseOnly';

/**
 * A site's row in the store (the `assets` table), field by field, as the
 * ingest's site lanes check it (`workers/ingest/src/routes/validate.ts`
 * `declaredString`). Not a register: nothing here licenses a write. Declared
 * as fields so its refusals are worded by `fieldRefusal` with the labels
 * beside the Tower's inputs, never by a request-body key.
 */
export const SITE_ROW_FIELDS: Readonly<Record<SiteRowField, RegisterField>> = {
  id: {
    name: 'id',
    label: 'Asset',
    type: 'store-asset-id',
    required: true,
    maxLength: ASSET_ID_MAX,
    describe: 'a domain or a short slug: example.com',
  },
  displayName: {
    name: 'displayName',
    label: 'Display name',
    type: 'string',
    required: true,
    maxLength: DISPLAY_NAME_MAX,
    describe: 'the name the desk shows',
  },
  domain: {
    name: 'domain',
    label: 'Domain',
    type: 'domain',
    required: false,
    maxLength: 253,
    describe: 'lowercase, a name not a URL: example.com',
  },
  status: {
    name: 'status',
    label: 'Lifecycle stage',
    type: 'enum',
    required: false,
    values: ASSET_STATUSES,
    describe: 'pre-launch, onboarding, baselining, live or retired',
  },
  senseOnly: {
    name: 'senseOnly',
    label: 'Automation',
    type: 'integer',
    required: false,
    min: 0,
    max: 1,
    describe: '1 monitors only, 0 may act',
  },
};

/**
 * A refusal and the field it is about: `field` is the declared field's `name`
 * whose rule broke, or null when the refusal is the row's or the list's as a
 * whole. The Add form outlines that one input; the lane and the CLI read only
 * `message`, through `rowRefusal` and `duplicateKey`.
 */
export interface RowIssue {
  field: string | null;
  message: string;
}

/**
 * Check a whole ROW against a register.
 *
 * A scalar register (a string list, a tracked query with no cluster) accepts the
 * bare value as well as the one-field object; everything else must be an object,
 * every required field present, and NO undeclared key — an unknown key is a
 * typo that would land in a config file nobody validates again.
 */
export function rowIssue(register: ConfigRegister, value: unknown): RowIssue | null {
  const whole = (message: string): RowIssue => ({ field: null, message });
  const at = (field: RegisterField, message: string | null): RowIssue | null =>
    message === null ? null : { field: field.name, message };
  if (register.fields === null) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return whole('value must be a JSON object (one asset\'s entry)');
    }
    return null;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    const scalar = register.scalarField === undefined ? null : fieldOf(register, register.scalarField);
    if (scalar === null) return whole('value must be a JSON object (one row)');
    return at(scalar, fieldRefusal(scalar, value));
  }
  for (const key of Object.keys(value)) {
    if (fieldOf(register, key) === null) {
      return whole(`${key} is not a field here — this one declares ${register.fields.map((f) => f.name).join(', ')}`);
    }
  }
  for (const field of register.fields) {
    const issue = at(field, fieldRefusal(field, (value as Row)[field.name]));
    if (issue !== null) return issue;
  }
  if (register.shape === 'array' && register.keyField !== null) {
    const key = (value as Row)[register.keyField as string];
    if (key === undefined || key === null || key === '') {
      return { field: register.keyField ?? null, message: `${register.keyField} is required` };
    }
  }
  return null;
}

/** `rowIssue`'s sentence alone — what the lane and the CLI print. */
export function rowRefusal(register: ConfigRegister, value: unknown): string | null {
  return rowIssue(register, value)?.message ?? null;
}

/**
 * The refusal for a field that may be set when the row is created and not
 * afterwards. A lane rule, not a UI one: a hand-written changeset would still
 * rename the key, so `config-apply-core.mjs` refuses the set too — which also
 * refuses a hand-authored rename, rightly, because a rename needs matching
 * edits in files and collectors this pipeline cannot make. Adding is
 * untouched: a new row must set its key.
 */
export function readOnlyFieldRefusal(field: RegisterField | null | undefined): string | null {
  if (field === null || field === undefined || field.readOnly !== true) return null;
  const because = field.readOnlyReason === undefined ? '' : ` — ${field.readOnlyReason}`;
  return `${field.name} is set when a row is created and not changed afterwards${because}`;
}

/** The state a fixed field shows beside its lock, in the table and on the Add
 * form: a label, not a rationale. */
export const FIXED_FIELD_LABEL: string = 'Fixed once added';

/** What a read-only field's lock says: its own state where it declares one (a
 * field no surface here writes), otherwise "Fixed once added". `null` for a
 * field that is not read-only. */
export function fixedFieldLabel(field: RegisterField | null | undefined): string | null {
  if (field === null || field === undefined || field.readOnly !== true) return null;
  return field.readOnlyReason ?? FIXED_FIELD_LABEL;
}

/**
 * `readOnlyFieldRefusal` for a whole row being replaced at its own pointer
 * (a scalar row, or clearing an optional field by removing its key). The
 * question is whether the write moved a read-only value: an unchanged key
 * rides along. `before` is the op's own `expect`, the row as the file held
 * it.
 */
export function readOnlyRowRefusal(register: ConfigRegister, before: JsonValue, after: JsonValue): string | null {
  for (const field of register.fields ?? []) {
    if (field.readOnly !== true) continue;
    const was = rowValue(register, before)[field.name];
    const now = rowValue(register, after)[field.name];
    if (was === undefined && now === undefined) continue;
    if (was !== now) return readOnlyFieldRefusal(field);
  }
  return null;
}

/**
 * A value outside the candidate set a field's value domain has. `fieldRefusal`
 * can only judge shape — a declaration cannot know which asset ids this OS
 * holds — so the candidates arrive from whoever does know: the browser passes
 * the integration matrix's asset list, the apply pipeline passes the roster.
 * An empty or absent set is "nobody answered", never "nothing is allowed".
 */
export function candidateRefusal(
  field: RegisterField | null | undefined,
  candidates: readonly string[] | null | undefined,
  value: unknown,
): string | null {
  // An open domain's list is a picker, not an allowlist.
  if (field !== null && field !== undefined && field.candidates === 'suggest') return null;
  if (candidates === undefined || candidates === null || candidates.length === 0) return null;
  if (typeof value !== 'string' || value === '') return null;
  if (candidates.includes(value)) return null;
  const shown = candidates.slice(0, 5).join(', ');
  return `${field!.name} ${JSON.stringify(value)} is not one of ${shown}${candidates.length > 5 ? ', …' : ''}`;
}

/**
 * One cluster, one spelling. Grouping is an exact string match on the stored
 * label, and the collector (`workers/ingest/src/dataforseo-dumps.ts`
 * `trackedLabel`) refuses the asset's whole panel with `config_invalid` when
 * two spellings coexist. A rule about the list alone, so `CollectionEditor`
 * applies it without the page's help.
 *
 * `exceptToken` is the row being edited: its own spelling is not a clash with
 * itself, so recasing a cluster only one row uses is allowed. `null` for the
 * Add form. Only a near miss is refused; an exact match joins the cluster and
 * a new label starts one.
 */
export function clusterSpellingRefusal(
  register: ConfigRegister,
  rows: readonly JsonValue[] | null | undefined,
  exceptToken: string | null,
  field: RegisterField,
  value: unknown,
): string | null {
  const cluster = register.clusterField;
  if (cluster === undefined || field.name !== cluster) return null;
  if (typeof value !== 'string') return null;
  const label = value.trim();
  if (label === '') return null;
  const key = label.toLowerCase();
  const items = rows ?? [];
  for (let index = 0; index < items.length; index += 1) {
    if (String(index) === String(exceptToken)) continue;
    const other = rowValue(register, items[index]!)[cluster];
    if (typeof other !== 'string') continue;
    const spelled = other.trim();
    if (spelled.toLowerCase() === key && spelled !== label) {
      return `spells one cluster two ways: ${JSON.stringify(spelled)} and ${JSON.stringify(label)} — pick one, or the collector refuses the panel`;
    }
  }
  return null;
}

/**
 * The lanes `config/signal-panels.README.md` counts as a SEARCH lane. Its own
 * validation snippet reads exactly these three out of `config/integrations.json`.
 */
export const SEARCH_LANES: readonly string[] = ['gsc', 'ga4', 'bing-webmaster'];

/** One asset's `config/integrations.json` entry as a flat `lane → status`
 * map, the shape `liveSearchLaneRefusal` judges. Anything that is not an entry
 * reads as `null`: nobody answered. */
export function laneStatuses(entry: unknown): Record<string, string> | null {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const statuses: Record<string, string> = {};
  for (const [lane, cell] of Object.entries(entry)) {
    if (cell !== null && typeof cell === 'object' && !Array.isArray(cell) && typeof cell.status === 'string') {
      statuses[lane] = cell.status;
    }
  }
  return statuses;
}

/**
 * Turning a roster row on is a claim about another file: an asset is
 * `enabled` only when one of its `gsc` / `ga4` / `bing-webmaster` lanes is
 * `live` in `config/integrations.json` (config/signal-panels.README.md). A
 * refresh pass over an asset with no live lane writes an empty panel dir,
 * which is indistinguishable on disk from a collapsed one.
 *
 * `statuses` is the asset's lanes as `laneStatuses` returns them; `null` or
 * an empty map refuses nothing. Only `enabled: true` is ever refused.
 */
export function liveSearchLaneRefusal(
  field: RegisterField,
  statuses: Record<string, string> | null | undefined,
  value: unknown,
): string | null {
  if (field.name !== 'enabled' || value !== true) return null;
  if (statuses === null || statuses === undefined) return null;
  if (Object.keys(statuses).length === 0) return null;
  if (SEARCH_LANES.some((lane) => statuses[lane] === 'live')) return null;
  // Enabled with no live source, a refresh would write an empty panel.
  return `enabled but no live search source in integrations.json — connect one of ${SEARCH_LANES.join(', ')} first`;
}

/**
 * The register whose keys are the asset ids this OS has: `config/integrations.json`
 * `/assets` carries one entry per asset, and `config/signal-panels.README.md`
 * makes "the roster's keys equal this file's keys" an invariant. Named by
 * register key so the file and container stay declared once.
 */
export const ASSET_ROSTER_REGISTER: ConfigRegisterKey = 'asset-integrations';

/** The roster's own file — what a caller has to read before it can pass
 * candidates. */
export function assetRosterFile(): string {
  return CONFIG_REGISTERS[ASSET_ROSTER_REGISTER].file;
}

/**
 * The asset ids a parsed roster file declares, or `[]` — which refuses
 * nothing, so a repo with no `config/integrations.json` still applies its
 * changesets.
 */
export function rosterAssetIds(doc: unknown): string[] {
  const register = CONFIG_REGISTERS[ASSET_ROSTER_REGISTER];
  let cur: unknown = doc;
  for (const token of register.container.slice(1).split('/')) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return [];
    cur = (cur as Row)[token];
  }
  if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return [];
  return Object.keys(cur);
}

/** Every declared field of a register whose value domain is the asset roster —
 * the fields `candidateRefusal` is asked about. */
export function assetIdFields(register: ConfigRegister): RegisterField[] {
  return (register.fields ?? []).filter((f) => f.type === 'asset-id');
}

/**
 * Is a row already using a value that has to be its own? The key field is
 * always one; a register may name more in `unique`. Read by the Tower before
 * it sends, so the operator sees it beside the field rather than as a 422.
 */
export function duplicateIssue(
  register: ConfigRegister,
  rows: readonly JsonValue[] | null | undefined,
  value: JsonValue,
): RowIssue | null {
  if (register.shape !== 'array') return null;
  const candidate = rowValue(register, value);
  const names = [...new Set([register.keyField, ...(register.unique ?? [])])];
  for (const name of names) {
    if (typeof name !== 'string') continue;
    const key = candidate[name];
    if (key === undefined) continue;
    const clash = (rows ?? []).some((row) => rowValue(register, row)[name] === key);
    // Named by its label, as `fieldRefusal` names a field.
    if (clash) {
      return { field: name, message: `${fieldLabel(fieldOf(register, name) ?? { name, label: '' })} ${JSON.stringify(key)} is already in this list` };
    }
  }
  return null;
}

/** `duplicateIssue`'s sentence alone. */
export function duplicateKey(
  register: ConfigRegister,
  rows: readonly JsonValue[] | null | undefined,
  value: JsonValue,
): string | null {
  return duplicateIssue(register, rows, value)?.message ?? null;
}

/** One stored item as a field map, expanding a scalar item into its one field.
 * The single way a register's rows become table rows. */
export function rowValue(register: ConfigRegister, item: JsonValue): { [key: string]: JsonValue } {
  if (item !== null && typeof item === 'object' && !Array.isArray(item)) return item;
  if (register.scalarField === undefined) return {};
  return { [register.scalarField]: item };
}
