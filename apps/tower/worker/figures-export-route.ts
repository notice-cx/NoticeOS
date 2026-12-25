// GET /api/assets/:id/figures — Download CSV on a product's Settings tab: its
// daily traffic, search and revenue, and its monthly revenue and costs.
//
// Every figure comes from the reader the product's own pages use, over every
// day the store keeps, so a total of the file is the total on the page. The
// file names a figure's source by the name people read and carries no account,
// property, credential or note: a note is free text and may hold anything.

import { assetDisplayName } from "@noticeos/contract/asset-name";
import { currencyMinorDigits } from "@noticeos/contract/money";
import type { WorkspaceStore } from "@noticeos/postgres";
import { operatorRevenueClock } from "../shared/daily-revenue";
import { costSourceLabel } from "../shared/cost-source";
import { costFamilyLabel, REVENUE_FAMILY_LABEL, type RecurringCost } from "../shared/financials";
import { shiftRevenueDate } from "../shared/revenue-projection";
import type { SignalTrend, SignalTrendSet } from "../shared/wall";
import { loadDailyRevenue } from "./daily-revenue";
import { crossOrigin, jsonError } from "./http";
import { cents } from "./ledger-history";
import { emptySignalTrendSet, loadSignalTrends } from "./signal-trends";

const COLUMNS = ["Product", "Date", "Type", "Figure", "Value", "Currency", "Source", "Time zone", "Status"] as const;

interface FigureRow {
  /** The day, or the first day of the month a monthly figure is for. */
  date: string;
  type: "Traffic" | "Search" | "Daily revenue" | "Monthly revenue" | "Monthly cost";
  figure: string;
  /** Digits only, written by this file. Empty is a day with no record; a measured zero is 0. */
  value: string;
  currency: string;
  source: string;
  /** The clock the day is counted on; empty when the source states none. */
  timeZone: string;
  status: "Recorded" | "Estimated" | "May still change" | "Part of the day" | "No record" | "Unknown currency" | "Booked" | "Forecast";
}

const NO_RECORD = { value: "", status: "No record" } as const;

const count = (value: number) => String(Number(value.toFixed(4)));
const percent = (value: number) => count(value * 100);

const SIGNALS: readonly {
  type: "Traffic" | "Search"; figure: string; integration: string;
  trend: (set: SignalTrendSet) => SignalTrend; write: (value: number) => string;
}[] = [
  { type: "Traffic", figure: "Active users", integration: "ga4", trend: (set) => set.activeUsers, write: count },
  { type: "Traffic", figure: "Sessions", integration: "ga4", trend: (set) => set.sessions, write: count },
  { type: "Traffic", figure: "Page views", integration: "ga4", trend: (set) => set.pageViews, write: count },
  { type: "Traffic", figure: "Events", integration: "ga4", trend: (set) => set.events, write: count },
  { type: "Search", figure: "Clicks", integration: "gsc", trend: (set) => set.webSearchClicks.google, write: count },
  { type: "Search", figure: "Impressions", integration: "gsc", trend: (set) => set.webSearchImpressions.google, write: count },
  { type: "Search", figure: "Click rate (%)", integration: "gsc", trend: (set) => set.searchCtr, write: percent },
  { type: "Search", figure: "Average position", integration: "gsc", trend: (set) => set.searchPosition, write: count },
  { type: "Search", figure: "Clicks", integration: "bing-webmaster", trend: (set) => set.webSearchClicks.bing, write: count },
  { type: "Search", figure: "Impressions", integration: "bing-webmaster", trend: (set) => set.webSearchImpressions.bing, write: count },
];

/** Exact minor units as a decimal in their own currency, never through a
 * float. A currency this runtime has no precision for has no amount to state. */
function money(amountMinor: number, currency: string): string | null {
  const digits = currencyMinorDigits(currency);
  if (digits === null) return null;
  const units = String(Math.abs(amountMinor)).padStart(digits + 1, "0");
  const whole = units.slice(0, units.length - digits);
  return `${amountMinor < 0 ? "-" : ""}${whole}${digits === 0 ? "" : `.${units.slice(-digits)}`}`;
}

function moneyCells(amountMinor: number, currency: string, status: FigureRow["status"]): Pick<FigureRow, "value" | "currency" | "status"> {
  const value = money(amountMinor, currency);
  return value === null ? { value: "", currency, status: "Unknown currency" } : { value, currency, status };
}

/** Every day from the first record to the last, so a day missed between them has a row. */
function daysBetween(first: string | undefined, last: string | undefined): string[] {
  const days: string[] = [];
  if (first === undefined || last === undefined) return days;
  for (let date = first; date <= last; date = shiftRevenueDate(date, 1)) days.push(date);
  return days;
}

/** How many days back a window ending today must reach to hold `first`, a
 * day over each way because the display calendar can move a record by one. */
const windowFrom = (first: string, now: Date) => Math.max(1, Math.ceil((now.getTime() - Date.parse(`${first}T00:00:00Z`)) / 86_400_000) + 2);

/** The saved settings the file is read with. */
interface FiguresConfig {
  osTimeZone: string;
  /** What a monthly cost is called. */
  recurringCosts: readonly RecurringCost[];
}

interface Kept {
  name: string;
  firstSignal: string | null;
  firstRevenue: string | null;
  sources: ReadonlyMap<string, string>;
  months: { kind: "revenue" | "cost"; month: string; family: string; currency: string; source: string | null; bookingState: string; amountMinor: bigint }[];
}

/** The product, or null when this workspace has none by that id. Nothing else
 * is read until it is found. The months are grouped as the product's Monthly
 * accounting groups them. */
async function readKept(store: WorkspaceStore, asset: string): Promise<Kept | null> {
  return store.read(async (tx) => {
    const [product] = await tx.query<{ displayName: string; isOs: boolean }>(
      `SELECT display_name AS "displayName", is_os AS "isOs" FROM noticeos.assets WHERE asset_id = $1`, [asset]);
    if (!product) return null;
    const [first] = await tx.query<{ signal: string | null; revenue: string | null }>(
      `SELECT (SELECT MIN(oldest.observed_date)::text
                 FROM noticeos.measurement_series s
                CROSS JOIN LATERAL (
                      SELECT o.observed_date FROM noticeos.signal_observations o
                       WHERE o.workspace_id = s.workspace_id AND o.series_id = s.series_id
                       ORDER BY o.observed_date LIMIT 1) oldest
                WHERE s.asset_id = $1) AS signal,
              (SELECT MIN(r.revenue_date)::text FROM noticeos.revenue_observations r WHERE r.asset_id = $1) AS revenue`, [asset]);
    const sources = await tx.query<{ integration: string; displayName: string }>(
      `SELECT integration, display_name AS "displayName" FROM noticeos_ref.integrations`);
    const months = await tx.query<Kept["months"][number]>(
      `SELECT l.kind, l.period_month::text AS month, l.family, l.currency, COALESCE(s.display_name, l.source) AS source,
              l.booking_state AS "bookingState", SUM(l.amount_minor)::bigint AS "amountMinor"
         FROM noticeos.financial_ledger l
         LEFT JOIN noticeos_ref.revenue_sources s ON l.kind = 'revenue' AND s.source = l.source
        WHERE l.asset_id = $1
        GROUP BY l.kind, l.period_month, l.family, l.currency, COALESCE(s.display_name, l.source), l.booking_state
        ORDER BY l.kind DESC, l.period_month, l.family COLLATE "C", COALESCE(s.display_name, l.source) COLLATE "C" NULLS LAST,
                 l.currency, l.booking_state`, [asset]);
    return {
      name: assetDisplayName(product.isOs, product.displayName),
      firstSignal: first?.signal ?? null, firstRevenue: first?.revenue ?? null,
      sources: new Map(sources.map((row) => [row.integration, row.displayName])),
      months,
    };
  });
}

function signalRows(set: SignalTrendSet, sources: ReadonlyMap<string, string>): FigureRow[] {
  return SIGNALS.flatMap(({ type, figure, integration, trend: pick, write }) => {
    const trend = pick(set);
    const points = [...(trend.contextSeries ?? []), ...trend.series];
    const values = new Map(points.map((point) => [point.t, point.v]));
    const estimated = new Set(trend.estimatedDates ?? []);
    return daysBetween(points[0]?.t, points.at(-1)?.t).map((date): FigureRow => {
      const value = values.get(date);
      const status = trend.provisionalFrom !== null && date >= trend.provisionalFrom ? "May still change"
        : estimated.has(date) ? "Estimated" : "Recorded";
      return { date, type, figure, currency: "", source: sources.get(integration) ?? integration, timeZone: trend.timeZone ?? "",
        ...(value === undefined ? NO_RECORD : { value: write(value), status }) };
    });
  });
}

/** The product's figures, one per row, each series oldest first. */
async function figureRows(store: WorkspaceStore, asset: string, kept: Kept, { osTimeZone, recurringCosts }: FiguresConfig, now: Date): Promise<FigureRow[]> {
  const [signals, revenue] = await Promise.all([
    kept.firstSignal === null ? emptySignalTrendSet()
      : loadSignalTrends(store, windowFrom(kept.firstSignal, now), { includeSecondarySeries: true, asset, timeZone: osTimeZone,
          // A source that stopped collecting still has the figures it left.
          collectedFrom: `${kept.firstSignal}T00:00:00.000Z` }).then((sets) => sets.get(asset) ?? emptySignalTrendSet()),
    kept.firstRevenue === null ? null
      : loadDailyRevenue(store, asset, { now, days: windowFrom(kept.firstRevenue, now), fallback: operatorRevenueClock(osTimeZone) }),
  ]);
  const daily = (revenue?.bySource ?? []).flatMap((source): FigureRow[] => {
    const amounts = new Map(source.days.map((day) => [day.date, day.amountMinor]));
    const partial = new Set(source.partialDates ?? []);
    return daysBetween(source.days[0]?.date, source.days.at(-1)?.date).map((date) => {
      const amount = amounts.get(date);
      return { date, type: "Daily revenue", figure: REVENUE_FAMILY_LABEL[source.family] ?? source.family, source: source.displayName,
        timeZone: source.clock.timeZone, ...(amount === undefined ? { ...NO_RECORD, currency: source.currency }
          : moneyCells(amount, source.currency, partial.has(date) ? "Part of the day" : "Recorded")) };
    });
  });
  const monthly = kept.months.map((row): FigureRow => ({
    date: row.month,
    type: row.kind === "cost" ? "Monthly cost" : "Monthly revenue",
    figure: row.kind === "cost" ? costFamilyLabel(row.family) : REVENUE_FAMILY_LABEL[row.family] ?? row.family,
    source: (row.kind === "cost" ? costSourceLabel(row.source, recurringCosts) : row.source) ?? "Not stated", timeZone: "",
    ...moneyCells(cents(row.amountMinor), row.currency, row.bookingState === "reconciled" ? "Booked" : "Forecast"),
  }));
  return [...signalRows(signals, kept.sources), ...daily, ...monthly];
}

/** One text cell. A spreadsheet runs a cell that starts with one of these
 * signs as a formula, and one that splits on another separator starts a new
 * cell after it, so the sign is made text in both places. */
export function textCell(value: string): string {
  const text = value.replace(/\p{Cc}+/gu, " ").trim().replace(/(^|[,;|])(\s*)(?=[=+\-@＝＋－＠])/gu, "$1$2'");
  return /[",;]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** The byte order mark is what makes Excel read the names as UTF-8. */
function figuresCsv(product: string, rows: readonly FigureRow[]): string {
  const name = textCell(product);
  return `\uFEFF${[COLUMNS.join(","), ...rows.map((row) => [name, row.date, row.type, textCell(row.figure), row.value,
    textCell(row.currency), textCell(row.source), textCell(row.timeZone), row.status].join(","))].join("\r\n")}\r\n`;
}

/** 405 method_not_allowed · 403 forbidden · 404 asset_not_found · 500 figures_export_failed. */
export async function handleFiguresExportRequest(
  request: Request, url: URL, store: WorkspaceStore, asset: string,
  { config, now }: { config: () => Promise<FiguresConfig>; now: Date },
): Promise<Response> {
  if (request.method !== "GET") return jsonError("method_not_allowed", 405);
  if (crossOrigin(request, url)) return jsonError("forbidden", 403);
  try {
    const kept = await readKept(store, asset);
    if (kept === null) return jsonError("asset_not_found", 404, { id: asset });
    const rows = await figureRows(store, asset, kept, await config(), now);
    const file = `${asset.replace(/[^A-Za-z0-9.-]+/gu, "-")}-figures-${now.toISOString().slice(0, 10)}.csv`;
    return new Response(figuresCsv(kept.name, rows), { headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${file}"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    } });
  } catch {
    return jsonError("figures_export_failed", 500);
  }
}
