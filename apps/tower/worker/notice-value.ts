// What Notice cost in a month and what it achieved, read from the ledger, the
// provider's per-request charges, workflow runs, outcome checks and closed
// tasks. The arithmetic is `@noticeos/contract/notice-value`'s; this file says
// which stored record is which charge, try or result. It reads one workspace
// and never a bank balance or a provider's prepaid credit.

import { assetDisplayName } from "@noticeos/contract/asset-name";
import { replacedCheckSql } from "@noticeos/contract/deploy-checks";
import { deployReferences } from "@noticeos/contract/deploy-references";
import { METERED_ARCHIVE_COST, METERED_DATA_PROVIDER, RESEARCH_COLLECTOR_ACTOR } from "@noticeos/contract/metered-spend";
import { currencyMinorDigits } from "@noticeos/contract/money";
import {
  MICROS, checkResult, summarizeNoticeValue, sumCharges,
  type ChargeState, type ValueAttempt, type ValueCharge, type ValueCheck, type ValueRelease,
} from "@noticeos/contract/notice-value";
import { javascriptInstant, type Transaction, type WorkspaceStore } from "@noticeos/postgres";
import { PERIOD_PATTERN, type RecurringCost } from "../shared/financials";
import type { NoticeClosedTasks, NoticeRun, NoticeRunPayload, NoticeValuePayload, RunCostBasis } from "../shared/notice-value";
import { shiftLabel } from "../shared/surface";
import { storedWatchScope, watchScopeText, watchSeriesLabel } from "../shared/watch-windows";
import { JSON_HEADERS, jsonError } from "./http";
import { cents, monthDate } from "./ledger-history";

type NoticeValueConfig = {
  recurringCosts: readonly RecurringCost[];
  /** The task projects, whose prefixes say which reference is a product's task. */
  beads: { spokes: readonly { asset: string; prefix: string }[] };
};

const DAY_MS = 86_400_000;
const RUN_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const SEARCH_DATA = `metered:${METERED_DATA_PROVIDER}`;
const MODEL_USAGE = "inference:";

/** Millionths of the currency's main unit, which every stored price fits exactly. */
const micros = (column: string) => `(${column} * ${MICROS})::bigint`;

type LedgerRow = { id: string; product: string; family: string; minor: bigint; currency: string; source: string | null; ref: string | null; namesRun: boolean; state: "estimated" | "reconciled" };
type RequestRow = { id: string; work: string; product: string; at: string; micros: bigint | null; reserved: bigint; done: boolean };
type PricedRow = { id: string; product: string | null; micros: bigint | null; state: "reported" | "estimated" | "unknown" };
type RunRow = { id: string; workflowId: string; name: string; products: string[]; retryOf: string | null; at: string; outcome: string | null };
type CheckRow = {
  id: string; product: string; refKind: string; ref: string; task: string | null; integration: string; metric: string; scope: string | null;
  thresholds: string | null; openedAt: string; closedAt: string | null; outcome: string | null; changePct: number | null;
};
type ReleaseRow = { number: number; product: string; at: string; ref: string | null; note: string | null };

// The ledger's estimate of the metered provider is made from the same report
// runs that are read below, so it counts only where no such record is left.
const LEDGER_SQL = `SELECT l.entry_id::text AS id, l.asset_id AS product, l.family, l.amount_minor AS minor, l.currency::text AS currency,
       l.source, l.ref, l.booking_state AS state,
       EXISTS (SELECT 1 FROM noticeos.analysis_workflow_runs r WHERE r.workspace_id = l.workspace_id AND r.run_id::text = l.ref) AS "namesRun"
  FROM noticeos.financial_ledger l
 WHERE l.kind = 'cost' AND l.period_month = $1::date
   AND NOT (l.booking_state = 'estimated' AND l.source = '${SEARCH_DATA}' AND (EXISTS (
     SELECT 1 FROM noticeos.archive_runs r
      WHERE r.workspace_id = l.workspace_id AND r.asset_id = l.asset_id AND r.integration = '${METERED_DATA_PROVIDER}'
        AND r.report_date >= l.period_month AND r.report_date < l.period_month + interval '1 month') OR EXISTS (
     SELECT 1 FROM noticeos.dataforseo_request_charges c
      WHERE c.workspace_id = l.workspace_id AND c.asset_id = l.asset_id
        AND c.reserved_at >= $1::date::timestamp AT TIME ZONE 'UTC' AND c.reserved_at < ($1::date + interval '1 month') AT TIME ZONE 'UTC')))
 ORDER BY l.entry_id`;

const REQUESTS_SQL = `SELECT attempt_id::text AS id, request_key AS work, asset_id AS product, reserved_at AS at,
       ${micros("provider_cost_usd")} AS micros, ${micros("reserve_usd")} AS reserved, provider_completed AS done
  FROM noticeos.dataforseo_request_charges
 WHERE reserved_at >= $1::timestamptz AND reserved_at < $2::timestamptz`;

// A report whose own request still has no confirmed price is counted at that
// request, so the report's unknown price adds nothing.
const REPORTS_SQL = `SELECT r.run_id AS id, r.asset_id AS product, r.cost_state AS state, ${micros(`(${METERED_ARCHIVE_COST})`)} AS micros
  FROM noticeos.archive_runs r
 WHERE r.integration = '${METERED_DATA_PROVIDER}' AND r.requested_at >= $1::timestamptz AND r.requested_at < $2::timestamptz
   AND CASE WHEN r.cost_state = 'unknown' THEN NOT EXISTS (
         SELECT 1 FROM noticeos.dataforseo_request_charges c
          WHERE c.workspace_id = r.workspace_id AND c.asset_id = r.asset_id AND c.provider_cost_usd IS NULL
            AND c.reserved_at >= r.requested_at AND c.reserved_at <= r.finished_at)
       ELSE ${METERED_ARCHIVE_COST} > 0 END`;

const RESEARCH_SQL = `SELECT research_id::text AS id, asset_id AS product, cost_state AS state, ${micros("cost_usd")} AS micros
  FROM noticeos.research_log
 WHERE provider = '${METERED_DATA_PROVIDER}' AND actor <> '${RESEARCH_COLLECTOR_ACTOR}'
   AND bought_at >= $1::timestamptz AND bought_at < $2::timestamptz`;

/** The month's runs, and every earlier run they retried. */
const RUNS_SQL = `WITH RECURSIVE tried AS (
  SELECT r.workspace_id, r.workflow_id, r.run_id, r.retry_of, r.created_at, r.result->>'outcome' AS outcome
    FROM noticeos.analysis_workflow_runs r
   WHERE r.created_at >= $1::timestamptz AND r.created_at < $2::timestamptz
  UNION
  SELECT r.workspace_id, r.workflow_id, r.run_id, r.retry_of, r.created_at, r.result->>'outcome'
    FROM noticeos.analysis_workflow_runs r
    JOIN tried t ON r.workspace_id = t.workspace_id AND r.workflow_id = t.workflow_id AND r.run_id = t.retry_of
)
SELECT t.run_id::text AS id, t.workflow_id::text AS "workflowId", w.name, w.asset_ids AS products, t.retry_of::text AS "retryOf",
       t.created_at AS at, t.outcome
  FROM tried t JOIN noticeos.analysis_workflows w ON w.workspace_id = t.workspace_id AND w.workflow_id = t.workflow_id`;

// Every check, whenever it closed: an earlier result decides whether a later
// one is new, and any check at all means that a release has one.
const CHECKS_SQL = `SELECT w.window_id AS id, w.asset_id AS product, w.ref_kind AS "refKind", w.ref, w.readback_bead AS task,
       w.metric_integration AS integration, w.metric, w.scope::text AS scope, w.thresholds::text AS thresholds,
       w.registered_at AS "openedAt", w.closed_at AS "closedAt", w.outcome,
       (SELECT max(r.delta_pct) FROM noticeos.watch_window_readings r
         WHERE r.workspace_id = w.workspace_id AND r.window_id = w.window_id AND r.final) AS "changePct"
  FROM noticeos.watch_windows w
 WHERE NOT ${replacedCheckSql("w")}`;

/** The month's releases, and every recorded change a check was opened on. */
const RELEASES_SQL = `SELECT a.annotation_number::int AS number, a.asset_id AS product, a.at, a.ref, a.note
  FROM noticeos.annotations a
 WHERE (a.kind = 'deploy' AND a.at >= $1::timestamptz AND a.at < $2::timestamptz)
    OR EXISTS (SELECT 1 FROM noticeos.watch_windows w
                WHERE w.workspace_id = a.workspace_id AND w.asset_id = a.asset_id AND w.ref_kind = 'annotation' AND w.ref = a.annotation_number::text)`;

const PRICE_STATE: Record<PricedRow["state"], ChargeState> = { reported: "billed", estimated: "pending", unknown: "unavailable" };

const ledgerMicros = (minor: bigint, currency: string): number | null => {
  const digits = currencyMinorDigits(currency);
  return digits === null || digits > 6 ? null : cents(minor) * 10 ** (6 - digits);
};

/** What the ledger says Notice cost: everything booked to the System, and a
 * product's model usage, search data, operator time and running costs. A
 * product's own hosting and domains are the product's cost, not Notice's. */
const costsNotice = (family: string, product: string | null) => product === null || family !== "infra";

interface Month { payload: NoticeValuePayload; modelUsage: (run: NoticeRun) => ValueCharge[] }

async function readMonth(tx: Transaction, period: string, config: NoticeValueConfig, now: Date): Promise<Month> {
  const since = `${period}-01T00:00:00.000Z`;
  const end = `${shiftLabel(period, 1)}-01T00:00:00.000Z`;
  const nowIso = now.toISOString();
  const open = nowIso < end;
  const until = !open ? end : nowIso > since ? nowIso : since;
  const span = [since, until];

  const assets = await tx.query<{ id: string; name: string; isOs: boolean; retired: boolean }>(
    `SELECT asset_id AS id, display_name AS name, is_os AS "isOs", status = 'retired' AS retired
       FROM noticeos.assets ORDER BY display_name, asset_id COLLATE "C"`);
  const system = new Set(assets.filter((asset) => asset.isOs).map((asset) => asset.id));
  const productOf = (asset: string | null) => asset === null || system.has(asset) ? null : asset;

  const ledger = await tx.query<LedgerRow>(LEDGER_SQL, [monthDate(period)]);
  const requests = await tx.query<RequestRow>(REQUESTS_SQL, span);
  const reports = await tx.query<PricedRow>(REPORTS_SQL, span);
  const research = await tx.query<PricedRow>(RESEARCH_SQL, span);
  const runs = await tx.query<RunRow>(RUNS_SQL, span);
  const checks = await tx.query<CheckRow>(CHECKS_SQL);
  const releases = await tx.query<ReleaseRow>(RELEASES_SQL, span);
  const taskDays = await tx.query<{ project: string; day: string; closed: string | null }>(
    `SELECT project, day::text AS day, closed_ids::text AS closed FROM noticeos.task_daily_counts WHERE day >= $1::date AND day < $2::date`,
    [monthDate(period), monthDate(shiftLabel(period, 1))]);

  const runIds = new Set(runs.map((run) => run.id));
  const booked: (ValueCharge & { usage: boolean })[] = ledger.flatMap((row) => {
    const product = productOf(row.product);
    if (!costsNotice(row.family, product)) return [];
    const amount = ledgerMicros(row.minor, row.currency);
    return [{
      id: `ledger:${row.id}`, product, usage: row.family === "inference" && !row.namesRun, source: row.source ?? row.family,
      ...(amount === null ? { state: "unavailable" as const, micros: null, currency: null }
        : { state: row.state === "reconciled" ? "billed" as const : "pending" as const, micros: amount, currency: row.currency }),
      ...(row.ref !== null && runIds.has(row.ref) ? { attempt: row.ref } : {}),
    }];
  });
  // A subscription the monthly import has not booked yet is still owed.
  const bookedSources = new Set(ledger.map((row) => JSON.stringify([row.product, row.source])));
  const declared = open && nowIso < since ? [] : config.recurringCosts.flatMap((cost: RecurringCost) => {
    const product = productOf(cost.asset);
    if (cost.from > period || (cost.to !== undefined && cost.to < period) || !costsNotice(cost.family, product)
      || bookedSources.has(JSON.stringify([cost.asset, `recurring:${cost.id}`]))) return [];
    return [{ id: `declared:${cost.id}`, product, usage: cost.family === "inference", source: `recurring:${cost.id}`, state: "pending" as const,
      micros: Math.round(cost.amountUsdPerMonth * MICROS), currency: "USD" }];
  });
  const statements = [...booked, ...declared];

  // A confirmed bill for the month's search data already holds its calls.
  const searchBills = new Map(booked.filter((charge) => charge.source === SEARCH_DATA && charge.state === "billed")
    .map((charge) => [charge.product, charge.id]));
  const searchCharge = (id: string, asset: string | null, state: ChargeState, amount: bigint | null): ValueCharge => {
    const product = productOf(asset);
    const bill = searchBills.get(product);
    return { id, product, source: SEARCH_DATA, state, micros: amount === null ? null : cents(amount), currency: amount === null ? null : "USD",
      ...(bill === undefined ? {} : { includedIn: bill }) };
  };
  const searches: ValueCharge[] = [
    // An unconfirmed request is held at the most it can cost.
    ...requests.map((row) => ({ ...searchCharge(`request:${row.id}`, row.product, row.micros === null ? "pending" : "billed", row.micros ?? row.reserved), attempt: `request:${row.id}` })),
    ...reports.map((row) => searchCharge(`report:${row.id}`, row.product, PRICE_STATE[row.state], row.micros)),
    ...research.map((row) => searchCharge(`research:${row.id}`, row.product, PRICE_STATE[row.state], row.micros)),
  ];

  // Model usage reaches the ledger by month, not by run. A finished run that no
  // cost names is part of the month's recorded usage, or its cost is unknown.
  const usageFor = (product: string | null) => statements.filter((charge) =>
    charge.usage && (charge.product === null || charge.product === product));
  const billedRuns = new Set(booked.map((charge) => charge.attempt));
  const byRun = new Map(runs.map((run) => [run.id, run]));
  const firstTry = (run: RunRow): string => {
    let first = run;
    for (let steps = runs.length; first.retryOf !== null && steps > 0; steps -= 1) {
      const before = byRun.get(first.retryOf);
      if (!before) return first.retryOf;
      first = before;
    }
    return first.id;
  };
  const tries: ValueAttempt[] = runs.map((run) => ({
    id: run.id, work: firstTry(run), kind: "run", product: run.products.length === 1 ? productOf(run.products[0]!) : null,
    at: javascriptInstant(run.at), state: run.outcome === null ? "running" : run.outcome === "failed" ? "failed" : "done",
  }));
  const basis = (run: ValueAttempt): RunCostBasis => billedRuns.has(run.id) ? "recorded" : run.state === "running" ? "waiting"
    : usageFor(run.product).length > 0 ? "not-split" : "missing";
  const unbilledRuns = tries.filter((run) => run.at >= since && !billedRuns.has(run.id) && run.state !== "running").map((run): ValueCharge => {
    const usage = usageFor(run.product)[0];
    return { id: `run:${run.id}`, product: run.product, source: MODEL_USAGE, state: "unavailable", micros: null, currency: null, attempt: run.id,
      ...(usage ? { includedIn: usage.id } : {}) };
  });

  const prefixes = new Map(config.beads.spokes.map((project) => [project.asset, project.prefix]));
  const references = (release: ReleaseRow) => deployReferences({ kind: "deploy", ref: release.ref, note: release.note }, prefixes.get(release.product) ?? null);
  const releaseId = (release: ReleaseRow) => references(release).task ?? references(release).commit ?? (release.ref?.trim() || `#${release.number}`);
  const byNumber = new Map(releases.map((release) => [JSON.stringify([release.product, String(release.number)]), release]));
  const changeOf = (check: CheckRow) => {
    const release = check.refKind === "annotation" ? byNumber.get(JSON.stringify([check.product, check.ref])) : undefined;
    return release ? releaseId(release) : check.ref;
  };
  const measured = new Set(checks.flatMap((check) => [changeOf(check), check.ref, check.task].map((ref) => JSON.stringify([check.product, ref]))));
  const unchecked: ValueRelease[] = releases.filter((release) => {
    const at = javascriptInstant(release.at);
    return at >= since && at < until && ![releaseId(release), ...references(release).tasks].some((ref) => measured.has(JSON.stringify([release.product, ref])));
  }).map((release) => ({ change: releaseId(release), product: productOf(release.product) }));
  const valueChecks = checks.map((check): ValueCheck => ({
    id: check.id, change: changeOf(check), product: productOf(check.product), measure: JSON.stringify([check.integration, check.metric, check.scope]),
    openedAt: javascriptInstant(check.openedAt), closedAt: check.closedAt === null ? null : javascriptInstant(check.closedAt),
    result: check.closedAt === null ? null
      : checkResult({ outcome: check.outcome, thresholds: check.thresholds === null ? null : JSON.parse(check.thresholds), changePct: check.changePct }),
  }));

  const value = summarizeNoticeValue({
    since, until, products: assets.filter((asset) => !asset.isOs && !asset.retired).map((asset) => asset.id),
    charges: [...statements, ...searches, ...unbilledRuns],
    attempts: [...tries, ...requests.map((row): ValueAttempt => ({ id: `request:${row.id}`, work: row.work, kind: "search", product: productOf(row.product),
      at: javascriptInstant(row.at), state: row.micros === null ? "unconfirmed" : row.done ? "done" : "failed" }))],
    checks: valueChecks, releases: unchecked,
  });
  const names = new Map(assets.map((asset) => [asset.id, assetDisplayName(asset.isOs, asset.name)]));
  const checkRows = new Map(checks.map((check) => [check.id, check]));
  const noticeRuns = value.attempts.filter((attempt) => attempt.kind === "run").map((attempt): NoticeRun => {
    const { workflowId, name } = byRun.get(attempt.id)!;
    return { id: attempt.id, workflowId, name, product: attempt.product, at: attempt.at, state: attempt.state,
      retry: attempt.retry, recovered: attempt.recovered, basis: basis(attempt), cost: attempt.cost };
  }).reverse();
  return {
    modelUsage: (run) => run.basis === "not-split" ? usageFor(run.product) : [],
    payload: {
      generatedAt: nowIso, period, open, total: value.total,
      products: value.products.map((totals) => ({ ...totals, displayName: names.get(totals.product!) ?? totals.product! })),
      unassigned: value.unassigned, runs: noticeRuns,
      changes: value.changes.map(({ change, product, result, countedBefore, checks: ids }) => ({ change, product, result, countedBefore,
        checks: ids.map((id) => {
          const check = checkRows.get(id)!;
          const scope = storedWatchScope(check.scope);
          return { id, measure: watchSeriesLabel(check.integration, check.metric), scope: scope === null ? null : watchScopeText(scope),
            changePct: check.changePct, closedAt: javascriptInstant(check.closedAt!) };
        }) })),
      closedTasks: closedTasks(taskDays, since, until, productOf),
    },
  };
}

/** Closed tasks per project. A day whose closings were not recorded is counted
 * as unread, never as a day without any. */
function closedTasks(rows: readonly { project: string; day: string; closed: string | null }[], since: string, until: string,
  productOf: (asset: string) => string | null): NoticeClosedTasks[] {
  const finishedDays = Math.floor((Date.parse(until) - Date.parse(since)) / DAY_MS);
  const projects = new Map<string, { ids: Set<unknown>; read: number }>();
  for (const { project, day, closed } of rows) {
    const found = projects.get(project) ?? { ids: new Set(), read: 0 };
    projects.set(project, found);
    const ids: unknown = closed === null ? null : JSON.parse(closed);
    if (!Array.isArray(ids)) continue;
    for (const id of ids) found.ids.add(id);
    if (Date.parse(day) + DAY_MS <= Date.parse(until)) found.read += 1;
  }
  return [...projects].map(([project, { ids, read }]) => ({ product: productOf(project), closed: ids.size, unreadDays: Math.max(0, finishedDays - read) }));
}

export function readNoticeValue(store: WorkspaceStore, period: string, config: NoticeValueConfig, now: Date): Promise<NoticeValuePayload> {
  return store.read(async (tx) => (await readMonth(tx, period, config, now)).payload);
}

/** One run's costs, from the same month the run is counted in; null for a run
 * this workspace does not hold. */
export function readNoticeRun(store: WorkspaceStore, runId: string, config: NoticeValueConfig, now: Date): Promise<NoticeRunPayload | null> {
  return store.read(async (tx) => {
    const [found] = await tx.query<{ at: string }>(`SELECT created_at AS at FROM noticeos.analysis_workflow_runs WHERE run_id = $1::uuid`, [runId]);
    if (!found) return null;
    const period = javascriptInstant(found.at).slice(0, 7);
    const { payload, modelUsage } = await readMonth(tx, period, config, now);
    const run = payload.runs.find((candidate) => candidate.id === runId.toLowerCase());
    return run ? { period, run, modelUsage: sumCharges(modelUsage(run)) } : null;
  });
}

/** `GET /api/financials?view=notice&period=YYYY-MM` and `?view=run&run=<id>`.
 * Both answer with costs, which every reader of Money may see. */
export async function handleNoticeValueRequest(request: Request, url: URL, store: WorkspaceStore, config: () => Promise<NoticeValueConfig>, now: Date): Promise<Response> {
  if (request.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET" } });
  const view = url.searchParams.get("view");
  const key = view === "notice" ? "period" : view === "run" ? "run" : null;
  const value = key === null ? null : url.searchParams.get(key);
  if (key === null || value === null || [...url.searchParams.keys()].sort().join() !== [key, "view"].sort().join()) {
    return jsonError("invalid_financials_view", 400);
  }
  if (key === "period" && !PERIOD_PATTERN.test(value)) return jsonError("period_malformed", 400);
  if (key === "run" && !RUN_ID.test(value)) return jsonError("run_malformed", 400);
  try {
    const payload = key === "period" ? await readNoticeValue(store, value, await config(), now) : await readNoticeRun(store, value, await config(), now);
    return payload ? Response.json(payload, { headers: JSON_HEADERS }) : jsonError("run_not_found", 404);
  } catch (error) {
    return jsonError("notice_value_failed", 500, { message: error instanceof Error ? error.message : String(error) });
  }
}
