// The connect panel's site list: what the account holds, matched to the
// portfolio's assets by domain, and the one press that saves the matches and
// collects them. Four rules decide a row:
//
//   1. A match is a suggestion. An account site whose host is the asset's own
//      domain (`siteHost`, the rule the Bing collector itself uses) is ticked,
//      and nothing is written until the operator presses Start.
//   2. Nothing is dropped. An asset the account lists no site for is a row
//      that says so; an account site no asset claims is listed under the rows;
//      a site the provider will not serve yet is listed, never ticked; an
//      asset the lane does not collect is a row saying why.
//   3. The write is the Data sources tab's: each confirmed site becomes the
//      `asset-lane` field ops `laneFieldOp` builds (`shared/lane-mapping-ops.ts`),
//      guarded by what the register holds now.
//   4. An unticked box is not a decision. A row the scheduled job collects
//      anyway that the operator unticks is either given a reason and saved as
//      Not using in the same press, or it stays collected and the row says so.
//
// A row is an asset with one entry per lane the provider collects; a
// portfolio provider (DataForSEO) lists its own candidates.

import type { CollectNowRefusal, DiscoveredSite, SiteDiscovery, SiteSpendPreview } from "@noticeos/contract/site-discovery";
import { siteHost } from "@noticeos/contract/site-discovery";
import { DATAFORSEO_BASELINE } from "./site-markets";
import { escapePointerToken, type FileJsonInsertOp, type FileJsonSetOp, type JsonValue } from "./changeset";
import { declineOps } from "./lane-decline";
import { laneFieldOp } from "./lane-mapping-ops";

/** Why a collect-now press bought nothing, in the words every control that
 * presses it shows. */
export const COLLECT_REFUSAL_LABEL: Record<CollectNowRefusal, string> = {
  paused: "Schedule paused",
  "in-flight": "Already collecting · try again soon",
  "not-connected": "Not connected",
  "no-sites": "Nothing to collect",
  "database-update-required": "Apply the Notice database update before collecting AdSense revenue",
  "not-supported": "Collects on its schedule",
  "over-cap": "Over the monthly data cap",
  "not-approved": "Off on this server · Its administrator can turn it on",
};

/** One portfolio asset as the panel matches it (the `…/sites` route builds it
 * from the assets table and the register). */
export interface SitesAsset {
  id: string;
  label: string;
  domain: string | null;
  /** The lifecycle stage (`assets.status`). */
  status: string;
  /** Whether the asset already has a configuration entry for data sources. */
  hasIntegrationEntry?: boolean;
  /** Per lane the provider collects: the register's cell — its posture, its
   * note (null when the key is absent) and the mapping fields it already
   * holds — or null when the asset has no entry. The posture and note are the
   * guards a "Not using" from this panel writes against. `funnels` is a
   * PostHog entry's saved funnel list as held, absent when the key is: the
   * guard a picked-up funnel list is written against, and never over. */
  cells: Record<string, { status: string; note?: string | null; mapping: Record<string, string | number>; funnels?: JsonValue } | null>;
}

/** `GET /api/integrations/:provider/sites`. */
export interface SitesPayload {
  discovery: SiteDiscovery;
  assets: SitesAsset[];
  /** A metered provider's spend preview; null for every free one. */
  spend: SiteSpendPreview | null;
  /** The lanes whose scheduled job collects an asset nothing is mapped for by
   * matching its own domain (Bing's fallback, `LANE_MAPPING`). On any other
   * lane — Mediavine, PostHog — a domain match is only a suggestion until
   * Start writes it. Absent: none. */
  domainMatch?: readonly string[];
}

/**
 * How one lane of one asset stands:
 *  - `mapped`   — the register already names a site the account lists;
 *  - `matched`  — the account lists a site on the asset's own domain;
 *  - `listed`   — a portfolio provider collects this asset (DataForSEO);
 *  - `not-ready`— the matching site is listed but the provider will not serve
 *                 it yet (Bing: not verified);
 *  - `unlisted` — the account lists nothing for it (`choices` may offer one).
 */
export type SiteLaneState = "mapped" | "matched" | "listed" | "not-ready" | "unlisted";

export interface SiteLane {
  lane: string;
  state: SiteLaneState;
  /** The site this lane would be collected from, before any pick. */
  site: DiscoveredSite | null;
  /** Ready sites of this lane that no asset claims, including manual picks
   * retained when a refreshed list offers a new domain suggestion. */
  choices: DiscoveredSite[];
  /** The register's mapping fields as held now; null when there is no cell. */
  saved: Record<string, string | number> | null;
}

/** Why a row cannot be collected here, drawn as a chip rather than a sentence. */
export type SiteExclusion = "not-using" | "not-applicable" | "pre-launch" | "no-domain";

export interface SiteRow {
  asset: SitesAsset;
  lanes: SiteLane[];
  excluded: SiteExclusion | null;
  /** Ticked when the panel opens: a mapped or matched, collectable row — and
   * the asset the panel was opened from, whenever it can be collected. */
  checked: boolean;
  /** The provider's scheduled job collects this asset without anything being
   * written here: the register maps a site the account lists, the account
   * holds one on the asset's own domain (Bing's fallback), or the portfolio
   * provider covers it. Unticking such a row does not stop it being
   * collected — only "Not using", with a reason, does. */
  scheduled: boolean;
  /** The asset the panel was opened from (an asset's source row). */
  preselected: boolean;
}

export interface SitePlan {
  provider: string;
  kind: "account" | "portfolio";
  rows: SiteRow[];
  /** Account sites no row claims — listed, never dropped. */
  others: DiscoveredSite[];
  /** Collect existing mappings without changing which account resources they read. */
  savedOnly?: boolean;
}

export interface SavedSiteCollection {
  googleFallbacks?: ReadonlySet<string>;
}

/** The lanes a provider's rows carry, in its own declared order. */
function lanesOf(payload: SitesPayload): string[] {
  const fromCells = [...new Set(payload.assets.flatMap((asset) => Object.keys(asset.cells)))];
  const fromSites = payload.discovery.ok ? payload.discovery.sites.map((site) => site.lane) : [];
  return [...new Set([...fromCells, ...fromSites])];
}

/** The site to prefer when one host has several: https before http, the site
 * root before a path, then the provider's own order. */
function preferred(sites: DiscoveredSite[]): DiscoveredSite | null {
  const rank = (site: DiscoveredSite) => (site.ref.startsWith("https://") ? 0 : 1) * 2 + (/^https?:\/\/[^/]+\/?$/.test(site.ref) ? 0 : 1);
  return [...sites].sort((a, b) => rank(a) - rank(b))[0] ?? null;
}

/** Publisher identity distinguishes the same domain listed by several accounts. */
export function siteChoiceLabel(site: DiscoveredSite): string {
  const account = site.lane === "adsense" ? site.ref.split("/")[1] : undefined;
  return account ? `${site.label} · ${account}` : site.label;
}

/** Does this saved mapping name that site? Every field the site writes must
 * already hold the site's value. */
export function holdsSiteMapping(saved: Record<string, string | number> | null, site: DiscoveredSite): boolean {
  const entries = Object.entries(site.mapping);
  return saved !== null && entries.length > 0 && entries.every(([field, value]) => saved[field] === value);
}

function exclusionOf(asset: SitesAsset, lanes: string[], kind: SitePlan["kind"], listed: boolean): SiteExclusion | null {
  const cells = lanes.map((lane) => asset.cells[lane]).filter((cell) => cell !== null && cell !== undefined);
  if (cells.length > 0 && cells.every((cell) => cell!.status === "not-applicable")) return "not-applicable";
  if (cells.length > 0 && cells.every((cell) => cell!.status === "skipped" || cell!.status === "not-applicable")) return "not-using";
  if (!asset.domain) return "no-domain";
  if (kind === "portfolio" && !listed) return asset.status === "pre-launch" ? "pre-launch" : "no-domain";
  return null;
}

/**
 * The panel's rows: every portfolio asset, matched to the account's sites.
 * `preselect` is the asset the panel was opened from; it leads the list.
 */
export function planSites(payload: SitesPayload, preselect: string | null = null, collection?: SavedSiteCollection): SitePlan {
  const savedOnly = collection !== undefined;
  const discovery = payload.discovery;
  const sites = discovery.ok ? discovery.sites : [];
  const kind = discovery.ok ? discovery.kind : "account";
  const lanes = lanesOf(payload);
  const claimed = new Set<DiscoveredSite>();
  const reservedAdSense = new Set<string>();
  const adSenseHosts = new Map<string, number>();
  if (discovery.provider === "adsense") {
    for (const asset of payload.assets) {
      const ref = asset.cells.adsense?.mapping.adsenseSite;
      if (typeof ref === "string") reservedAdSense.add(ref);
      const host = siteHost(asset.domain);
      if (host !== null && exclusionOf(asset, ["adsense"], kind, false) === null) {
        adSenseHosts.set(host, (adSenseHosts.get(host) ?? 0) + 1);
      }
    }
  }

  // First pass: what each asset's lanes already point at or match by domain.
  const drafts = payload.assets.map((asset) => {
    const host = siteHost(asset.domain);
    const own = sites.filter((site) => kind === "portfolio" ? site.asset === asset.id : false);
    const entries = lanes.map((lane) => {
      const cell = asset.cells[lane];
      const saved = cell === undefined || cell === null ? null : cell.mapping;
      const ofLane = sites.filter((site) => site.lane === lane);
      if (kind === "portfolio") {
        const site = own.find((entry) => entry.lane === lane) ?? null;
        return { lane, saved, site, state: (site ? "listed" : "unlisted") as SiteLaneState };
      }
      const mapped = ofLane.find((site) => holdsSiteMapping(saved, site)) ?? null;
      if (savedOnly) {
        if (cell?.status === "skipped" || cell?.status === "not-applicable") return { lane, saved, site: null, state: "unlisted" as const };
        // A manual mapping still collects when the current account list omits it.
        const fallback = collection.googleFallbacks?.has(`${asset.id}/${lane}`) === true;
        const ref = saved?.propertyId || saved?.siteUrl || saved?.adsenseSite || (saved?.host && saved?.projectId)
          || (fallback ? `${lane}-account` : null);
        const site: DiscoveredSite | null = mapped ?? (ref ? {
          lane, ref: String(ref), label: fallback ? "Saved account mapping" : String(ref),
          host: null, mapping: saved ?? {}, ready: true,
        } : null);
        return { lane, saved, site, state: (site ? "mapped" : "unlisted") as SiteLaneState };
      }
      const onDomain = host === null ? [] : ofLane.filter((site) =>
        site.host === host && (lane !== "adsense" || (adSenseHosts.get(host) === 1 && !reservedAdSense.has(site.ref))));
      const automatic = lane === "adsense" && onDomain.length !== 1 ? [] : onDomain;
      const ready = preferred(automatic.filter((site) => site.ready));
      const site = mapped ?? ready ?? preferred(automatic);
      const state: SiteLaneState = mapped ? "mapped" : ready ? "matched" : site ? "not-ready" : "unlisted";
      return { lane, saved, site, state };
    });
    for (const entry of entries) if (entry.site) claimed.add(entry.site);
    return { asset, entries, listed: own.length > 0 };
  });

  const unclaimed = sites.filter((site) =>
    !claimed.has(site) && (site.lane !== "adsense" || !reservedAdSense.has(site.ref)));
  const domainMatch = new Set(payload.domainMatch ?? []);
  const rows: SiteRow[] = drafts.map(({ asset, entries, listed }) => {
    const excluded = savedOnly && entries.some((entry) => entry.site?.ready) ? null : exclusionOf(asset, lanes, kind, listed);
    const siteLanes: SiteLane[] = entries.map((entry) => ({
      ...entry,
      choices: kind === "account" && !savedOnly ? unclaimed.filter((site) => site.lane === entry.lane && site.ready) : [],
    }));
    const collectable = excluded === null && siteLanes.some((lane) => lane.site !== null && lane.site.ready);
    const suggested = siteLanes.some((lane) => lane.state === "mapped" || lane.state === "matched" || lane.state === "listed");
    // Collected on schedule with nothing written: a saved mapping, the
    // portfolio's own membership, or a domain match on a lane that falls back
    // to one (a Mediavine or PostHog match is not).
    const onSchedule = !savedOnly && siteLanes.some((lane) => lane.state === "mapped" || lane.state === "listed" || (lane.state === "matched" && domainMatch.has(lane.lane)));
    const preselected = preselect === asset.id;
    return { asset, lanes: siteLanes, excluded, checked: collectable && (suggested || preselected), scheduled: excluded === null && onSchedule, preselected };
  });

  // The asset the panel was opened for first, then what will be collected,
  // then the rest; the portfolio's own order within each.
  const order = (row: SiteRow) => (row.preselected ? 0 : row.checked ? 1 : row.excluded ? 3 : 2);
  rows.sort((a, b) => order(a) - order(b));
  return { provider: discovery.provider, kind, rows, others: kind === "account" && !savedOnly ? unclaimed : [], savedOnly };
}

/** What the operator has chosen on the list: which rows are ticked, and, for a
 * row the account listed nothing for, which of the unclaimed sites they picked. */
export interface SiteSelection {
  checked: ReadonlySet<string>;
  /** asset → lane → the picked site's ref. */
  picks: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** asset → the reason the operator picked for an unticked scheduled row, in
   * their words. Absent: nothing chosen yet. */
  declined?: Readonly<Record<string, string>>;
}

export function initialSelection(plan: SitePlan): SiteSelection {
  return { checked: new Set(plan.rows.filter((row) => row.checked).map((row) => row.asset.id)), picks: {}, declined: {} };
}

/** Only explicit operator choices; absent rows follow the latest suggestions. */
export interface SiteChoices {
  checked: Readonly<Record<string, boolean>>;
  picks: SiteSelection["picks"];
  declined: NonNullable<SiteSelection["declined"]>;
}

/** Rebase unsaved choices on the current list and register guards. A lost
 * manual option unticks its row so a replacement needs confirmation. */
export function reconcileSiteChoices(plan: SitePlan, previous: SiteChoices): { choices: SiteChoices; selection: SiteSelection } {
  const checked: Record<string, boolean> = {};
  const picks: Record<string, Record<string, string>> = {};
  const declined: Record<string, string> = {};
  for (const row of plan.rows) {
    const id = row.asset.id;
    if (previous.checked[id] !== undefined) checked[id] = previous.checked[id];
    if (previous.declined[id] !== undefined) declined[id] = previous.declined[id];
    for (const [laneId, ref] of Object.entries(previous.picks[id] ?? {})) {
      const lane = row.lanes.find((entry) => entry.lane === laneId);
      const available = lane && [lane.site, ...lane.choices].some((site) => site?.ref === ref && site.ready);
      if (row.excluded === null && available) (picks[id] ??= {})[laneId] = ref;
      else checked[id] = false;
    }
  }
  const selection: SiteSelection = { checked: new Set(), picks, declined };
  selection.checked = new Set(plan.rows.filter((row) =>
    (checked[row.asset.id] ?? row.checked) && rowCollectable(row, selection)).map((row) => row.asset.id));
  return { choices: { checked, picks, declined }, selection };
}

/**
 * What one row will come to when Start is pressed:
 *  - `collect`    — ticked: its mapping saved and its first collection run now;
 *  - `not-using`  — unticked with a reason: saved as the Data sources row's own
 *                   Not using, so the scheduled job stops collecting it;
 *  - `undecided`  — unticked with no reason yet, and the scheduled job still
 *                   collects it: the row has to say so, because an unticked
 *                   box reads as "not collected" and it is not;
 *  - null         — unticked and nothing collects it anyway, or it cannot be
 *                   collected here at all (a chip on the row says why).
 * A reason is never assumed: `undecided` stays undecided until one is picked.
 */
export type RowDecision = "collect" | "not-using" | "undecided";

export function rowDecision(row: SiteRow, selection: SiteSelection): RowDecision | null {
  if (!rowCollectable(row, selection)) return null;
  if (selection.checked.has(row.asset.id)) return "collect";
  if (!row.scheduled || !row.lanes.some((lane) => row.asset.cells[lane.lane])) return null;
  return selection.declined?.[row.asset.id] === undefined ? "undecided" : "not-using";
}

/** The site a row's lane will be collected from under the current selection. */
export function chosenSite(row: SiteRow, lane: SiteLane, selection: SiteSelection): DiscoveredSite | null {
  const pick = selection.picks[row.asset.id]?.[lane.lane];
  if (pick !== undefined) return [lane.site, ...lane.choices].find((site) => site?.ref === pick && site.ready) ?? null;
  return lane.site !== null && lane.site.ready ? lane.site : null;
}

/** Can this row be ticked now? It must be collectable and have a ready site. */
export function rowCollectable(row: SiteRow, selection: SiteSelection): boolean {
  return row.excluded === null && row.lanes.some((lane) => chosenSite(row, lane, selection) !== null);
}

/** Account sites still unclaimed once the operator's picks are taken out. */
export function unclaimedSites(plan: SitePlan, selection: SiteSelection): DiscoveredSite[] {
  const picked = new Set(Object.values(selection.picks).flatMap((lanes) => Object.values(lanes)));
  return plan.others.filter((site) => !picked.has(site.ref));
}

export interface StartPlan {
  /** The `asset-lane` writes, one per field that changes. Empty when every
   * confirmed site is already mapped (or the lane needs no mapping). */
  ops: (FileJsonInsertOp | FileJsonSetOp)[];
  /** The assets whose first collection runs now. */
  assets: string[];
  /** The assets saved as Not using in the same press. */
  declined: string[];
}

/**
 * What one press of Start writes and collects: for every ticked, collectable
 * row, each chosen site's mapping fields through the Data sources tab's own
 * `laneFieldOp` — skipping a field that already holds the value — and the row's
 * asset in the collection. For every unticked row the scheduled job would
 * still collect and the operator gave a reason for, the Data sources row's own
 * Not using (`declineOps`, shared/lane-decline.ts) on each of its lanes, in the
 * same changeset. An unticked row with no reason writes nothing: it is still
 * collected on schedule, and says so.
 */
export function startPlan(plan: SitePlan, selection: SiteSelection): StartPlan {
  const ops: StartPlan["ops"] = [];
  const assets: string[] = [];
  const declined: string[] = [];
  for (const row of plan.rows) {
    const decision = rowDecision(row, selection);
    if (decision === "not-using") {
      const reason = selection.declined![row.asset.id]!;
      for (const lane of row.lanes) {
        const cell = row.asset.cells[lane.lane];
        if (!cell) continue;
        ops.push(...declineOps(row.asset.id, lane.lane, { status: cell.status, note: cell.note ?? null }, reason));
      }
      declined.push(row.asset.id);
      continue;
    }
    if (decision !== "collect") continue;
    assets.push(row.asset.id);
    for (const lane of row.lanes) {
      const site = chosenSite(row, lane, selection);
      if (site === null) continue;
      if (lane.saved === null) {
        if (!plan.savedOnly && lane.lane === "adsense") {
          const entry = { status: "needs-setup", since: new Date().toISOString().slice(0, 10), ...site.mapping };
          const holder = `/assets/${escapePointerToken(row.asset.id)}`;
          ops.push({ kind: "file-json-insert", file: "config/integrations.json",
            pointer: row.asset.hasIntegrationEntry ? `${holder}/adsense` : holder,
            value: row.asset.hasIntegrationEntry ? entry : { adsense: entry },
          });
        }
        continue;
      }
      for (const [field, value] of Object.entries(plan.savedOnly ? {} : site.mapping)) {
        const held = lane.saved[field] ?? null;
        if (held === value) continue;
        ops.push(laneFieldOp(row.asset.id, lane.lane, field, held, value));
      }
      // Saved-only runs preserve an explicit list, including an empty one.
      // Guard the project as well as the list before importing its funnels.
      const held = row.asset.cells[lane.lane]?.funnels;
      if (site.funnels && site.funnels.length > 0 && (held === undefined || (!plan.savedOnly && Array.isArray(held) && held.length === 0))) {
        if (plan.savedOnly) {
          for (const [field, value] of Object.entries(site.mapping)) {
            ops.push(laneFieldOp(row.asset.id, lane.lane, field, value, value));
          }
        }
        ops.push(laneFieldOp(row.asset.id, lane.lane, "funnels", held ?? null, site.funnels as unknown as JsonValue));
      }
    }
  }
  return { ops, assets, declined };
}

/** How many funnels a row brings from its project, under the current choice. */
export function rowFunnels(row: SiteRow, selection: SiteSelection): number {
  return row.lanes.reduce((sum, lane) => sum + (chosenSite(row, lane, selection)?.funnels?.length ?? 0), 0);
}

/** A DataForSEO row's market, in words: the saved codes, else the baseline. */
export function marketOf(lane: SiteLane): { locationCode: number; languageCode: string } {
  const location = lane.saved?.locationCode;
  const language = lane.saved?.languageCode;
  return {
    locationCode: typeof location === "number" ? location : DATAFORSEO_BASELINE.locationCode,
    languageCode: typeof language === "string" ? language : DATAFORSEO_BASELINE.languageCode,
  };
}

/** What the confirmed sites' first week is likely to cost, and at most. */
export function spendFor(spend: SiteSpendPreview, sites: number): { weekUsd: number | null; ceilingUsd: number; afterUsd: number | null } {
  const weekUsd = spend.perSiteWeekUsd === null ? null : spend.perSiteWeekUsd * sites;
  return { weekUsd, ceilingUsd: spend.perSiteCeilingUsd * sites, afterUsd: weekUsd === null ? null : spend.spentUsd + weekUsd };
}
