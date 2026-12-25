// What removing an asset clears, and what restoring a removed one puts back.
//
// A removed asset is an archived asset that no settings name (`isRemovedAsset`,
// @noticeos/contract/asset-lifecycle): its row and everything it recorded stay
// in the store, and the assets the Tower lists leave it out. Removal is one
// changeset over the settings documents, each entry guarded by the value read,
// carried with the changeset that puts every entry back.

import { isRemovedAsset } from "@noticeos/contract/asset-lifecycle";
import {
  PORTFOLIO_REVIEW_FILE,
  PORTFOLIO_REVIEW_POINTER,
  readStripeProductMapping,
  readTempoMppSettings,
} from "@noticeos/contract/configuration";
import { SEARCH_TERMS_FILE } from "@noticeos/contract/search-terms";
import type { FileJsonDeleteOp, FileJsonInsertOp, FileOp, JsonValue } from "./changeset";
import { changesetSlug, toPointer } from "./changeset";
import { defaultAssetEntryOps } from "./asset-wizard";
import { CONFIG_REGISTERS, fieldOf } from "./config-registers";
import { entityReleaseOp, type EntityRow } from "./entities";
import { domainOrderTerm, type DomainOrder, type RecurringCost } from "./financials";
import type { LaneScope } from "./integrations";
import { SITE_DISPLAY_FILE } from "./site-display";

/** `config/integrations.json` `/assets` is the list of assets the settings
 * know. Its entry is deleted last and put back first, so no step of either
 * changeset names an asset the list does not hold. */
const ASSET_LIST_FILE = "config/integrations.json";

/** The other registers keyed by asset id at `/assets`. */
const ASSET_ENTRY_FILES = [
  "config/signal-panels.json",
  SEARCH_TERMS_FILE,
  "config/counters.json",
  "config/value-events.json",
  "config/ga4-custom-dimensions.json",
] as const;
type AssetEntryFile = (typeof ASSET_ENTRY_FILES)[number] | typeof ASSET_LIST_FILE;

const PULL_FILE = "config/pull.json";
const NO_NIGHTLY_REPORT_FILE = "config/constants.json";
const NO_NIGHTLY_REPORT_POINTER = "/no_nightly_report";

const ENTITIES_FILE = "config/entities.json";

/**
 * Whether `asset` is removed: archived, with no entry in the saved asset
 * list. `assetListSaved` is false when `integrations` is the built-in copy,
 * which lists no asset and says nothing about a saved entry: an archived asset
 * is then not known to be removed and stays archived.
 */
export function assetRemoved(
  storedStatus: string,
  asset: string,
  integrations: { assets: Readonly<Record<string, unknown>> },
  assetListSaved = true,
): boolean {
  return assetListSaved && isRemovedAsset(storedStatus, Object.hasOwn(integrations.assets, asset));
}

/** The settings documents an asset can have an entry in, each as saved: a
 * guarded delete carries the entry it read, so a value the Tower derives for
 * display would refuse the write. */
export interface AssetSettingsDocuments {
  /** Each file's `/assets` map, by repo path. */
  assets: Readonly<Record<AssetEntryFile, Readonly<Record<string, unknown>> | null>>;
  /** `config/serp-panel.json` `/proposals`: each names its asset. */
  proposals: Readonly<Record<string, unknown>> | null;
  /** `config/pull.json`, whole: an array of entries naming their asset. */
  pull: readonly unknown[];
  /** `config/entities.json` `/entities`, in file order. */
  entities: readonly EntityRow[];
  /** `config/tower.json` `/sites`. */
  display: Readonly<Record<string, unknown>> | null;
  /** `config/constants.json` `/no_nightly_report`; null when never saved. */
  noNightlyReport: readonly unknown[] | null;
  /** The assets chosen for AI portfolio review, as saved; null when the
   * selection is every asset or was never saved. */
  portfolioReview: readonly unknown[] | null;
}

function objectAt(document: unknown, key: string): Readonly<Record<string, unknown>> | null {
  if (document === null || typeof document !== "object" || Array.isArray(document)) return null;
  const held = (document as Record<string, unknown>)[key];
  return held !== null && typeof held === "object" && !Array.isArray(held) ? (held as Record<string, unknown>) : null;
}

function listAt(document: unknown, key: string): readonly unknown[] | null {
  if (document === null || typeof document !== "object" || Array.isArray(document)) return null;
  const held = (document as Record<string, unknown>)[key];
  return Array.isArray(held) ? held : null;
}

/** The documents `assetRemovalChange` reads, out of the saved documents by repo
 * path. A document nobody saved holds no entry. */
export function assetSettingsDocuments(saved: ReadonlyMap<string, unknown>): AssetSettingsDocuments {
  const assets = {} as Record<AssetEntryFile, Readonly<Record<string, unknown>> | null>;
  for (const file of [...ASSET_ENTRY_FILES, ASSET_LIST_FILE] as const) assets[file] = objectAt(saved.get(file), "assets");
  const pull = saved.get(PULL_FILE);
  return {
    assets,
    proposals: objectAt(saved.get(SEARCH_TERMS_FILE), "proposals"),
    pull: Array.isArray(pull) ? pull : [],
    entities: (listAt(saved.get(ENTITIES_FILE), "entities") ?? []) as EntityRow[],
    display: objectAt(saved.get(SITE_DISPLAY_FILE), "sites"),
    noNightlyReport: listAt(saved.get(NO_NIGHTLY_REPORT_FILE), "no_nightly_report"),
    portfolioReview: listAt(objectAt(saved.get(PORTFOLIO_REVIEW_FILE), "portfolio_brief"), "asset_ids"),
  };
}

/** One changeset and the changeset that reverses it. */
export interface AssetSettingsChange {
  ops: FileOp[];
  undo: FileOp[];
  slug: string;
}

function entryOf(map: Readonly<Record<string, unknown>> | null | undefined, asset: string): JsonValue | undefined {
  if (map === null || map === undefined || !Object.hasOwn(map, asset)) return undefined;
  return map[asset] as JsonValue;
}

/** An entry as a whole-row write takes it. A register that declares its
 * fields refuses a row with any other key, so a key it no longer declares
 * stays out of the row that Undo puts back. */
function asInserted(file: string, pointer: string, entry: JsonValue): JsonValue {
  const container = pointer.slice(0, pointer.lastIndexOf("/"));
  const register = Object.values(CONFIG_REGISTERS).find((held) => held.file === file && held.container === container);
  if (register === undefined || register.fields === null) return entry;
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return entry;
  return Object.fromEntries(Object.entries(entry).filter(([key]) => fieldOf(register, key) !== null));
}

function assetOf(entry: unknown): unknown {
  return entry !== null && typeof entry === "object" && !Array.isArray(entry)
    ? (entry as { asset?: unknown }).asset
    : undefined;
}

/**
 * Every settings entry `asset` has, removed in one changeset. Money records
 * (`config/domain-costs.json`, `config/recurring-costs.json`), a provider's own
 * product and account mappings, and the task project list are not settings of
 * the asset alone and stay; the confirmation names the ones still booking or
 * linked (`removalLeftovers`), each with where it is ended. Saved provider
 * keys stay unless the operator ticks their deletion on the confirmation.
 *
 * `listed` says whether the settings in force list the asset. Null when they
 * do and the saved documents hold no such entry: the settings in force then
 * come from where a guarded write cannot reach, and a changeset would leave
 * the asset listed.
 */
export function assetRemovalChange(
  asset: string,
  documents: AssetSettingsDocuments,
  listed: boolean,
): AssetSettingsChange | null {
  if (listed && entryOf(documents.assets[ASSET_LIST_FILE], asset) === undefined) return null;
  const ops: FileOp[] = [];
  // Built in the order the ops run; reversed at the end.
  const back: FileOp[] = [];
  const remove = (op: FileJsonDeleteOp, restore: FileJsonInsertOp) => {
    ops.push(op);
    back.push(restore);
  };

  const removeEntry = (file: AssetEntryFile) => {
    const entry = entryOf(documents.assets[file], asset);
    if (entry === undefined) return;
    const pointer = toPointer(["assets", asset]);
    remove(
      { kind: "file-json-delete", file, pointer, expect: entry },
      { kind: "file-json-insert", file, pointer, value: asInserted(file, pointer, entry) },
    );
  };
  for (const file of ASSET_ENTRY_FILES) removeEntry(file);

  for (const [id, proposal] of Object.entries(documents.proposals ?? {})) {
    if (assetOf(proposal) !== asset) continue;
    const pointer = toPointer(["proposals", id]);
    remove(
      { kind: "file-json-delete", file: SEARCH_TERMS_FILE, pointer, expect: proposal as JsonValue },
      { kind: "file-json-insert", file: SEARCH_TERMS_FILE, pointer, value: proposal as JsonValue },
    );
  }

  // Highest index first, so no delete moves a row a later delete names. The
  // file takes a new row only at its end, and nothing reads its order.
  documents.pull
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => assetOf(entry) === asset)
    .reverse()
    .forEach(({ entry, index }) => {
      remove(
        { kind: "file-json-delete", file: PULL_FILE, pointer: toPointer([index]), expect: entry as JsonValue },
        { kind: "file-json-insert", file: PULL_FILE, pointer: "/-", value: entry as JsonValue },
      );
    });

  const shown = entryOf(documents.display, asset);
  if (shown !== undefined) {
    const pointer = toPointer(["sites", asset]);
    remove(
      { kind: "file-json-delete", file: SITE_DISPLAY_FILE, pointer, expect: shown },
      { kind: "file-json-insert", file: SITE_DISPLAY_FILE, pointer, value: asInserted(SITE_DISPLAY_FILE, pointer, shown) },
    );
  }

  const release = entityReleaseOp(documents.entities, asset);
  if (release !== null) {
    ops.push(release);
    back.push({ ...release, expect: release.value, value: release.expect });
  }

  // An id on a saved list of asset ids: the list without it, guarded by the
  // list read.
  const dropFromList = (file: typeof NO_NIGHTLY_REPORT_FILE, pointer: string, list: readonly unknown[] | null) => {
    if (list === null || !list.includes(asset)) return;
    const held = [...list] as JsonValue[];
    const next = held.filter((id) => id !== asset);
    const set = (expect: JsonValue[], value: JsonValue[]): FileOp => ({ kind: "file-json-set", file, pointer, expect, value });
    ops.push(set(held, next));
    back.push(set(next, held));
  };
  dropFromList(NO_NIGHTLY_REPORT_FILE, NO_NIGHTLY_REPORT_POINTER, documents.noNightlyReport);
  dropFromList(PORTFOLIO_REVIEW_FILE, PORTFOLIO_REVIEW_POINTER, documents.portfolioReview);

  removeEntry(ASSET_LIST_FILE);

  return { ops, undo: back.reverse(), slug: changesetSlug("remove-asset", asset) };
}

/** A removed asset's settings, started again: the two entries Add writes. */
export function assetRestoreChange(
  asset: string,
  catalog: readonly { id: string; scope: LaneScope }[],
  at: Date,
): AssetSettingsChange {
  const ops = defaultAssetEntryOps(asset, catalog, at);
  const undo = ops
    .map((op): FileJsonDeleteOp => ({ kind: "file-json-delete", file: op.file, pointer: op.pointer, expect: op.value }))
    .reverse();
  return { ops, undo, slug: changesetSlug("restore-asset", asset) };
}

/**
 * Something outside the asset's settings that still names it after Remove and
 * that Remove leaves as it is: a cost still booking, a provider product or
 * realm whose revenue books to it, or the task project linked to it. The
 * confirmation names each with where it is ended.
 */
export type RemovalLeftover =
  | { kind: "recurring-cost"; label: string; amountUsdPerMonth: number }
  | { kind: "domain-order"; domain: string; lastPeriod: string }
  | { kind: "stripe-product"; product: string }
  | { kind: "tempo-realm"; realm: string }
  | { kind: "task-project"; prefix: string };

/** What `removalLeftovers` reads, as the settings in force hold it. */
export interface RemovalLeftoverSources {
  recurringCosts: readonly RecurringCost[];
  domainOrders: readonly DomainOrder[];
  /** `config/integrations.json` as saved: its `/stripeProducts` and
   * `/tempoMpp`. */
  integrationsDocument: unknown;
  taskProjects: readonly { asset: string; prefix: string }[];
  /** The operator's month, `YYYY-MM`. A cost that ended before it, and a domain
   * order whose term is over, no longer books. */
  currentPeriod: string;
}

export function removalLeftovers(asset: string, sources: RemovalLeftoverSources): RemovalLeftover[] {
  const rows: RemovalLeftover[] = [];
  for (const cost of sources.recurringCosts) {
    if (cost.asset !== asset || (cost.to !== undefined && cost.to < sources.currentPeriod)) continue;
    rows.push({ kind: "recurring-cost", label: cost.label, amountUsdPerMonth: cost.amountUsdPerMonth });
  }
  for (const order of sources.domainOrders) {
    const { last } = domainOrderTerm(order);
    if (order.asset !== asset || last < sources.currentPeriod) continue;
    rows.push({ kind: "domain-order", domain: order.domain, lastPeriod: last });
  }
  const document = sources.integrationsDocument;
  const held = document !== null && typeof document === "object" && !Array.isArray(document)
    ? (document as Record<string, unknown>)
    : {};
  const stripe = readStripeProductMapping(held.stripeProducts);
  for (const [product, target] of Object.entries(stripe?.products ?? {})) {
    if (target === asset) rows.push({ kind: "stripe-product", product });
  }
  for (const mapping of readTempoMppSettings(held.tempoMpp)?.mappings ?? []) {
    if (mapping.asset === asset) rows.push({ kind: "tempo-realm", realm: mapping.realm });
  }
  for (const spoke of sources.taskProjects) {
    if (spoke.asset === asset) rows.push({ kind: "task-project", prefix: spoke.prefix });
  }
  return rows;
}
