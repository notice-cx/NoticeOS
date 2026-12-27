// The stored facts one product's brief is drawn from. Every read is bounded
// and read-only, takes nothing from a request but the product, and needs only
// a workspace's store, so the page and the hourly check read the same facts.

import type { ChannelRow, ChannelSnapshot } from "../shared/asset-detail";
import type { BriefFacts, BriefFunnel } from "../shared/product-brief";
import { operatorRevenueClock } from "../shared/daily-revenue";
import { parseProductSnapshot } from "../shared/product-snapshot";
import { watchSeriesLabel } from "../shared/watch-windows";
import { currencyMinorDigits } from "@noticeos/contract/money";
import { readJourneyDefinitions, type JourneyFunnelResult } from "@noticeos/contract/journeys";
import { effectiveReleaseAnnotations, releaseFromNote } from "@noticeos/contract/release-annotations";
import { NegativeByPage } from "@noticeos/contract";
import { savedOsTimeZone } from "@noticeos/contract/time-zone-setting";
import { javascriptInstant, type WorkspaceStore } from "@noticeos/postgres";
import { readAssetFirstPartyFunnels } from "./asset-first-party-funnels";
import { assetJourneys, readJourneyBinding } from "./asset-journeys";
import { readLatestChecks } from "./codebase-history";
import { loadDailyRevenue } from "./daily-revenue";
import { loadDecisions } from "./decision-actions";
import { readWatchWindows } from "./watch-window-reader";
import { assetDocumentKey, type AssetIdentity } from "./workspace-document";

const REPORTS = 7;
const RELEASE_DAYS = 60;
const REVENUE_DAYS = 28;

/** The scheduled collection behind each provider's reports. A connection test
 * says nothing about them. */
const COLLECTIONS: Readonly<Record<string, { provider: string; label: string }>> = {
  "ga4-daily": { provider: "ga4", label: "Google Analytics" }, "ga4-archive": { provider: "ga4", label: "Google Analytics" },
  "gsc-daily": { provider: "gsc", label: "Search Console" }, "gsc-archive": { provider: "gsc", label: "Search Console" },
  "bing-daily": { provider: "bing-webmaster", label: "Bing" }, "bing-archive": { provider: "bing-webmaster", label: "Bing" },
  "posthog-archive": { provider: "posthog", label: "PostHog" }, "clarity-export": { provider: "clarity", label: "Clarity" },
  "mediavine-revenue": { provider: "mediavine", label: "Mediavine" }, "adsense-revenue": { provider: "adsense", label: "AdSense" },
  "stripe-revenue": { provider: "stripe", label: "Stripe" },
};
/** A product's source settings name two revenue providers by what they measure. */
const SETTING_PROVIDERS: Readonly<Record<string, string>> = { "ad-network": "mediavine", subscriptions: "stripe" };

type Json = Record<string, unknown>;
const object = (value: unknown): Json | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : null;

function parsed(json: string | null | undefined): unknown {
  if (!json) return null;
  try { return JSON.parse(json); } catch { return null; }
}

function channelSnapshot(value: unknown): ChannelSnapshot | null {
  const raw = object(value);
  if (!raw || typeof raw.windowStart !== "string" || typeof raw.windowEnd !== "string" || !Array.isArray(raw.rows)) return null;
  const rows = raw.rows.filter((row): row is ChannelRow => {
    const { channel, sessions, share } = object(row) ?? {};
    return typeof channel === "string" && channel !== "" && typeof sessions === "number" && sessions >= 0 && typeof share === "number";
  });
  return { windowStart: raw.windowStart, windowEnd: raw.windowEnd, provisionalDates: [], rows: rows.sort((a, b) => b.sessions - a.sessions) };
}

/** The newest analysis, for what the brief quotes: arrivals, product funnels
 * and the name of each finding a founder set aside. */
async function readAnalysis(store: WorkspaceStore, asset: string) {
  const [row] = await store.read(tx => tx.query<{ payload: string }>(
    `SELECT payload::text AS payload FROM noticeos.asset_insight_snapshots WHERE asset_id = $1
      ORDER BY generated_at DESC, created_at DESC, snapshot_id DESC LIMIT 1`, [asset]));
  const snapshot = object(parsed(row?.payload));
  const own = snapshot?.asset === asset ? snapshot : null;
  const titles = new Map<string, string>();
  for (const list of [own?.items, own?.suppressedItems]) {
    for (const item of Array.isArray(list) ? list.map(object) : []) {
      if (typeof item?.key === "string" && typeof item.title === "string") titles.set(item.key, item.title);
    }
  }
  return { payload: own ? row!.payload : null, channels: channelSnapshot(own?.channels), product: parseProductSnapshot(own?.product), titles };
}

type DocumentRow = { key: string; body: string; at: string; by: string | null };

function journeyFunnel(result: JourneyFunnelResult, definition: { label: string; steps: { id: string; label: string }[] }): BriefFunnel | null {
  const usable = [result.current28, result.current7].find(period => period?.complete && period.quality !== "unavailable");
  if (!usable) return null;
  const counts = new Map(usable.steps.map(step => [step.id, step.users]));
  const own = result.identity === "first-party";
  return { id: result.journeyId, label: definition.label, from: usable.startDate, at: usable.endDate, unit: own ? result.unit ?? "visitors" : "people",
    source: own ? { id: "report/journeys", label: "Daily report" } : { id: "ga4/journeys", label: "Google Analytics" },
    steps: definition.steps.map(step => ({ label: step.label, count: counts.get(step.id) ?? null })) };
}

export async function readBriefFacts(store: WorkspaceStore, asset: AssetIdentity, now: Date): Promise<BriefFacts> {
  const { id } = asset;
  const goalKey = await assetDocumentKey("product-goal", asset);
  const [documents, analysis, releases, reports, health, code, watches, decisions] = await Promise.all([
    store.read(tx => tx.query<DocumentRow>(
      `SELECT document_key AS key, body::text AS body, updated_at AS at, updated_by AS by FROM noticeos.config_documents
        WHERE workspace_id = $1 AND document_key = ANY($2::text[])`, [tx.workspaceId, ["value-events", "integrations", "constants", goalKey]])),
    readAnalysis(store, id),
    store.read(tx => tx.query<{ at: string; kind: string; ref: string | null; note: string | null }>(
      `SELECT at, kind, ref, note FROM noticeos.annotations
        WHERE asset_id = $1 AND at >= $2::timestamptz AND at <= $3::timestamptz AND (kind = 'deploy' OR note LIKE 'noticeos-release-v1:%')
        ORDER BY at DESC, annotation_number DESC LIMIT 1000`,
      [id, new Date(now.getTime() - RELEASE_DAYS * 86_400_000).toISOString(), now.toISOString()])),
    store.read(tx => tx.query<{ generatedAt: string | null; receivedAt: string; feedback: string | null; tests: string | null; builds: string | null }>(
      `SELECT envelope->>'generatedAt' AS "generatedAt", received_at AS "receivedAt", (envelope->'negativeByPage')::text AS feedback,
              envelope#>>'{metrics,tests_failed,last24h}' AS tests, envelope#>>'{metrics,failed_builds,last24h}' AS builds
         FROM noticeos.current_pulses WHERE asset_id = $1 ORDER BY pulse_date DESC LIMIT $2`, [id, REPORTS])),
    store.read(tx => tx.query<{ capability: string; outcome: string; failure: string | null; at: string; readAt: string | null }>(
      `SELECT t.capability, s.outcome, s.failure_kind AS failure, s.finished_at AS at, s.last_success_finished_at AS "readAt"
         FROM noticeos.capability_targets t
         JOIN noticeos.integration_capability_state s ON s.workspace_id = t.workspace_id AND s.target_seq = t.target_seq
        WHERE (t.asset_id = $1 OR t.asset_id IS NULL) AND t.capability = ANY($2::text[])
        ORDER BY s.finished_at DESC, s.target_seq DESC`, [id, Object.keys(COLLECTIONS)])),
    readLatestChecks(store, id),
    readWatchWindows(store, id),
    loadDecisions(store, id),
  ]);
  const saved = new Map(documents.map(row => [row.key, { body: object(parsed(row.body)), at: javascriptInstant(row.at), by: row.by }]));
  const settings = object(object(saved.get("integrations")?.body?.assets)?.[id]) ?? {};
  const events = saved.get("value-events");
  const definitions = object(object(events?.body?.assets)?.[id])?.journeys;
  const active = (readJourneyDefinitions(definitions) ?? []).filter(journey => journey.kind === "funnel" && journey.status === "active");
  const constants = saved.get("constants");
  const [binding, own, revenue] = await Promise.all([
    readJourneyBinding(store, id, object(settings.ga4) ?? undefined),
    readAssetFirstPartyFunnels(store, id, definitions, now),
    loadDailyRevenue(store, id, { now, days: REVENUE_DAYS, fallback: operatorRevenueClock(savedOsTimeZone(constants?.body, "UTC")) }),
  ]);

  const refused = new Map<string, BriefFacts["refused"][number] & { newest: boolean }>();
  for (const row of health) {
    const { provider, label } = COLLECTIONS[row.capability]!;
    const known = refused.get(provider);
    const readAt = row.readAt === null ? null : javascriptInstant(row.readAt);
    if (!known) refused.set(provider, { provider, label, lastReadAt: readAt, newest: row.outcome === "failure" && row.failure === "access" });
    else if (readAt && (!known.lastReadAt || readAt > known.lastReadAt)) known.lastReadAt = readAt;
  }
  const cap = object(constants?.body?.monthly_caps)?.data_usd;
  const goal = saved.get(goalKey);
  const failures = (value: string | null) => value !== null && Number.isFinite(Number(value)) ? Number(value) : null;
  return {
    now: now.toISOString(),
    releases: effectiveReleaseAnnotations(releases.map(row => ({ ...row, at: javascriptInstant(row.at) }))).map(({ at, ref, note }) => {
      const name = releaseFromNote(note)?.commit ?? ref;
      return { at, label: !name ? "A release" : `Release ${/^[a-f0-9]{40}$/u.test(name) ? name.slice(0, 7) : name}` };
    }),
    refused: [...refused.values()].filter(row => row.newest).map(({ newest: _, ...row }) => row),
    off: Object.entries(settings).filter(([, source]) => ["skipped", "not-applicable"].includes(String(object(source)?.status)))
      .map(([lane]) => SETTING_PROVIDERS[lane] ?? lane),
    channels: analysis.channels,
    productFunnels: analysis.product?.funnels ?? [],
    journeys: active.map(journey => ({ id: journey.id, label: journey.label, goal: journey.goal, steps: journey.steps.map(step => step.label) })),
    journeysSavedAt: events?.at ?? null,
    funnels: [...assetJourneys(analysis.payload, definitions, binding).funnels, ...own].flatMap(result => {
      const definition = active.find(journey => journey.id === result.journeyId);
      return definition ? journeyFunnel(result, definition) ?? [] : [];
    }),
    revenue: revenue.bySource.flatMap(source => source.reportedThrough === null ? [] : [{
      provider: source.provider, source: source.source, name: source.displayName, family: source.family, currency: source.currency,
      from: revenue.from, reportedThrough: source.reportedThrough,
      amountMinor: source.days.length ? source.days.reduce((sum, day) => sum + day.amountMinor, 0) : null,
      minorDigits: currencyMinorDigits(source.currency) ?? 2,
    }]),
    reports: reports.map(row => {
      const pages = NegativeByPage.array().safeParse(parsed(row.feedback));
      const at = row.generatedAt && Number.isFinite(Date.parse(row.generatedAt)) ? new Date(row.generatedAt).toISOString() : javascriptInstant(row.receivedAt);
      return { generatedAt: at, pages: pages.success ? pages.data : null, failedTests: failures(row.tests), failedBuilds: failures(row.builds) };
    }),
    code: code && Number.isFinite(Date.parse(code.generatedAt)) ? { ...code, generatedAt: new Date(code.generatedAt).toISOString() } : null,
    checks: watches.open.map(watch => ({ id: watch.id, provider: watch.metricIntegration, series: watchSeriesLabel(watch.metricIntegration, watch.metric),
      scope: watch.scope, note: watch.note, registeredAt: watch.registeredAt, nextCheckDate: watch.nextCheckDate,
      finalCheckDate: watch.finalCheckDate ?? null, readings: watch.readings, checks: watch.checks })),
    setAside: decisions.filter(row => row.kind === "finding" && row.status === "dismissed").flatMap(row => {
      const title = analysis.titles.get(row.key);
      return title ? [{ key: row.key, title, at: row.decidedAt }] : [];
    }),
    goal: goal && typeof goal.body?.goal === "string" && goal.body.goal.trim() ? { text: goal.body.goal, at: goal.at, by: goal.by } : null,
    paidDataCap: constants && typeof cap === "number" && Number.isFinite(cap) ? { usd: cap, at: constants.at } : null,
  };
}
