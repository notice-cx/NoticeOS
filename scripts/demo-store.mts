import { stripeSnapshotRecord } from '../packages/contract/src/stripe-report.mjs';
// Typed relational seed behind the native new-installation boundary.
import { generateDemoScenario, demoStripeSales, demoStripeSnapshot, demoCodebaseReports, demoScenarioHash, demoProperties, demoSourceValues, shiftDemoDay, type DemoCodebaseReport, type DemoScenario, type DemoPulse } from './demo-scenario.mjs';
import { demoBankingReading } from './demo-banking.mjs';
import type { Transaction } from '../packages/postgres/src/store.mjs';
import { MEDIAVINE_REVENUE_SOURCE, STRIPE_REVENUE_SOURCE } from '../packages/contract/src/revenue-sources.mjs';
import type { evaluatePulse as PulseEvaluator, MetricBaseline } from '../packages/contract/src/rules.js';
import type { evaluateCodebaseRules as CodebaseEvaluator, pickComparisonReport as ComparisonPicker, CodebaseRuleReport, CodebaseRuleThresholds } from '../packages/contract/src/codebase-measures.js';
type Evaluator = typeof PulseEvaluator;
/** The released codebase rules: the evaluator, its choice of comparison report and the default thresholds. */
export interface DemoCodebaseRules { evaluateCodebaseRules: typeof CodebaseEvaluator; pickComparisonReport: typeof ComparisonPicker; DEFAULT_CODEBASE_RULE_THRESHOLDS: Readonly<CodebaseRuleThresholds>; }
/** A flag a codebase rule raised on a seeded report, and the later report that resolved it. */
export interface DemoCodebaseFlag { asset: string; date: string; firedAt: string; resolvedAt: string | null; ruleId: string; severity: 'info' | 'warn'; kind: 'anomaly' | 'opportunity'; metric: string | null; message: string; inputs: Record<string, unknown>; }
const HISTORY = ['assets', 'pulses', 'codebase_reports', 'flags', 'annotations', 'ledger_entries', 'measurement_series', 'signal_runs', 'mediavine_sites', 'watch_windows', 'job_runs', 'task_snapshots', 'notifications', 'integration_connections', 'mercury_readings'];

/** Existing rules, with four matching weekdays; no private threshold copy. */
export function demoPulseVerdicts(scenario: DemoScenario, pulse: DemoPulse, evaluatePulse: Evaluator) {
  const baselines: Record<string, MetricBaseline> = {};
  for (const metric of Object.keys(pulse.metrics)) {
    const dates = [7, 14, 21, 28].map(offset => shiftDemoDay(pulse.date, -offset));
    const readings = dates.map(date => scenario.pulses.find(p => p.asset === pulse.asset && p.date === date)?.metrics[metric]?.last24h);
    if (readings.every(value => value !== undefined)) baselines[metric] = { perDay: readings.reduce<number>((sum, value) => sum + value!, 0) / 4, source: 'same-weekday-4w', sampleSize: 4, comparisonDates: dates, windowHours: 24 };
  }
  return evaluatePulse(pulse, { baselineByMetric: baselines, requireHistoricalBaseline: true });
}

/** The released codebase rules over codebase reports in the order they
 * arrived, as earlier releases ran them after each report: a rule the report
 * can evaluate resolves that rule's open flag for the site, then fires again
 * while it holds. `numbers` are the stored report numbers, in the same order. */
export function demoCodebaseVerdicts(reports: readonly DemoCodebaseReport[], rules: DemoCodebaseRules, numbers: readonly number[] = reports.map((_, i) => i + 1)): DemoCodebaseFlag[] {
  const read: CodebaseRuleReport[] = reports.map((report, i) => ({ reportNumber: numbers[i]!, reportDate: report.date, revision: 1, commit: report.envelope.repository.commit, measures: report.envelope.measures }));
  const order = reports.map((_, i) => i).sort((a, b) => reports[a]!.receivedAt.localeCompare(reports[b]!.receivedAt) || a - b);
  const flags: DemoCodebaseFlag[] = [];
  const open = new Map<string, DemoCodebaseFlag>();
  const arrived: number[] = [];
  for (const i of order) {
    const report = reports[i]!;
    const comparison = rules.pickComparisonReport(report.date, arrived.filter(j => reports[j]!.asset === report.asset).map(j => read[j]!));
    for (const verdict of rules.evaluateCodebaseRules(read[i]!, comparison, rules.DEFAULT_CODEBASE_RULE_THRESHOLDS)) {
      if (!verdict.evaluable) continue;
      const key = `${report.asset}/${verdict.ruleId}`;
      const held = open.get(key);
      if (held) { held.resolvedAt = report.receivedAt; open.delete(key); }
      if (!verdict.fired || verdict.message === null) continue;
      const flag: DemoCodebaseFlag = { asset: report.asset, date: report.date, firedAt: report.receivedAt, resolvedAt: null, ruleId: verdict.ruleId,
        severity: verdict.severity, kind: verdict.kind, metric: verdict.metric, message: verdict.message, inputs: verdict.inputs };
      flags.push(flag);
      open.set(key, flag);
    }
    arrived.push(i);
  }
  return flags;
}

/** Past days the seed gives an open-alert count. */
const ALERT_COUNT_DAYS = 90;
/** The portfolio's open-alert count at the start of each past day, read from
 * the alerts just seeded: each is raised and perhaps resolved, never dismissed
 * or snoozed, so its two instants say when it was open. The outages seeded
 * later never span midnight, so they change none of these counts. The cutoff's
 * own day is left to the OS report's rollup. */
async function fillAlertCounts(tx: Transaction, cutoff: string): Promise<void> {
  const today = cutoff.slice(0, 10);
  const days = Array.from({ length: ALERT_COUNT_DAYS }, (_, i) => `${shiftDemoDay(today, i - ALERT_COUNT_DAYS)}T00:00:00.000Z`);
  await tx.execute(`INSERT INTO noticeos.alert_daily_counts (workspace_id, asset_id, day, observed_at, open, errors, warnings, median_open_age_hours)
    SELECT $1::uuid, NULL, (d.at AT TIME ZONE 'UTC')::date, d.at, count(f.flag_id),
      count(*) FILTER (WHERE f.severity = 'error'), count(*) FILTER (WHERE f.severity = 'warn'),
      percentile_cont(0.5) WITHIN GROUP (ORDER BY (extract(epoch FROM d.at - f.fired_at) / 3600)::float8)
      FROM unnest($2::timestamptz[]) AS d(at)
      LEFT JOIN noticeos.current_flags f ON f.fired_at <= d.at AND (f.resolved_at IS NULL OR f.resolved_at > d.at)
     GROUP BY d.at`, [tx.workspaceId, days]);
}

/** One application-role transaction. Caller owns a proven new development DB. */
export async function fillDemo(tx: Transaction, scenario: DemoScenario, { evaluatePulse, codebaseRules, developmentProfile }: { evaluatePulse: Evaluator; codebaseRules: DemoCodebaseRules; developmentProfile: { setting: string; value: string } }) {
  const canonical = generateDemoScenario(scenario.manifest);
  if (demoScenarioHash(canonical) !== demoScenarioHash(scenario)) throw new Error('Demo facts differ from their declared scenario.');
  if (typeof evaluatePulse !== 'function') throw new Error('The released pulse evaluator is required.');
  if (typeof codebaseRules?.evaluateCodebaseRules !== 'function' || typeof codebaseRules.pickComparisonReport !== 'function' || !codebaseRules.DEFAULT_CODEBASE_RULE_THRESHOLDS) throw new Error('The released codebase rules are required.');
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('noticeos.dev-seed', 0))");
  const [profile] = await tx.query('SELECT current_setting($1, true) AS profile', [developmentProfile.setting]);
  if (profile?.profile !== developmentProfile.value) throw new Error('Demo seed refuses a database not marked for development.');
  const [held] = await tx.query(`SELECT ${HISTORY.map(table => `(SELECT count(*) FROM noticeos.${table})::int AS ${table}`).join(', ')}`);
  if (!held || HISTORY.some(table => held[table] !== 0)) throw new Error('Demo seed refuses a workspace already holding data.');
  const ws = tx.workspaceId;
  for (const asset of scenario.assets) {
    await tx.execute(`INSERT INTO noticeos.assets (workspace_id, asset_id, domain, display_name, status, sense_only, is_os, created_at, updated_at)
      VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8::timestamptz, $8::timestamptz)`, [ws, asset.id, asset.domain, asset.name, asset.status, asset.senseOnly === true, asset.isOs === true, asset.createdAt]);
  }
  // One run per source over the site's whole history, as an import names the
  // properties the register maps. GA4 keeps yesterday provisional; Bing has
  // answered through the day before, as it does each morning.
  const { referenceDate, cutoff } = scenario.manifest;
  for (const asset of scenario.assets.filter(a => !a.isOs)) {
    const daily = scenario.daily.filter(d => d.asset === asset.id);
    const properties = demoProperties(asset);
    for (const integration of ['ga4', 'gsc', ...(properties.bing ? ['bing-webmaster' as const] : [])] as const) {
      const lastAge = integration === 'bing-webmaster' ? -2 : -1;
      const observed = daily.filter(day => day.age <= lastAge && !(integration === 'ga4' && day.reportMissing));
      const property = integration === 'ga4' ? properties.ga4 : integration === 'gsc' ? properties.gsc : properties.bing!;
      const provisional = integration === 'ga4' ? shiftDemoDay(referenceDate, -1) : null;
      const [run] = await tx.query<{ run_seq: bigint }>(`INSERT INTO noticeos.signal_runs (workspace_id, run_id, asset_id, integration, credential_ref, property_ref, time_zone,
        started_at, finished_at, status, window_start, window_end, data_state, provisional_from, provider_rows, observation_count)
        VALUES ($1::uuid, $2, $3, $4, 'synthetic-demo', $5, $6, $7::timestamptz, $7::timestamptz, 'success', $8::date, $9::date, $10, $11::date, $12, $13) RETURNING run_seq`,
        [ws, `demo-${asset.prefix}-${integration}`, asset.id, integration, property, scenario.manifest.providerTimeZone, cutoff, daily[0]!.date, shiftDemoDay(referenceDate, lastAge),
          provisional === null ? 'final' : 'includes-provisional', provisional, observed.length, observed.length * 4]);
      for (const metric of Object.keys(demoSourceValues(daily[0]!, integration))) {
        const [series] = await tx.query<{ series_id: bigint }>(`INSERT INTO noticeos.measurement_series (workspace_id, asset_id, integration, property_ref, time_zone, metric)
          VALUES ($1::uuid, $2, $3, $4, $5, $6) RETURNING series_id`, [ws, asset.id, integration, property, scenario.manifest.providerTimeZone, metric]);
        await tx.execute(`INSERT INTO noticeos.signal_observations (workspace_id, run_seq, series_id, observed_date, value)
          SELECT $1::uuid, $2::bigint, $3::bigint, v.date, v.value FROM unnest($4::date[], $5::float8[]) AS v(date, value)`, [ws, run!.run_seq, series!.series_id, observed.map(d => d.date), observed.map(d => demoSourceValues(d, integration)[metric]!)]);
      }
    }
  }
  const banking = demoBankingReading(scenario, cutoff);
  await tx.execute(`INSERT INTO noticeos.integration_connections
    (workspace_id, connection_id, provider, scope, account, created_at, updated_at)
    VALUES ($1::uuid, $2::uuid, 'mercury', 'shared', 'Synthetic demo', $3::timestamptz, $3::timestamptz)`,
    [ws, banking.connectionId, cutoff]);
  await tx.execute(`INSERT INTO noticeos.mercury_readings
    (workspace_id, reading_id, connection_id, connection_updated_at, observed_at, payload)
    VALUES ($1::uuid, $2::uuid, $3::uuid, $4::timestamptz, $5::timestamptz, $6::jsonb)`,
    [ws, banking.id, banking.connectionId, banking.connectionUpdatedAt, banking.at, JSON.stringify(banking.snapshot)]);
  const entries = new Map<string, bigint>();
  for (const row of scenario.ledger) {
    const [written] = await tx.query<{ entry_id: bigint }>(`INSERT INTO noticeos.ledger_entries (workspace_id, kind, asset_id, period_month, family, amount_minor, currency, source, booking_state, supersedes_id, note, recorded_at, external_id, coverage_start, coverage_end, coverage_complete)
      VALUES ($1::uuid, $2, $3, $4::date, $5, $6::bigint, $7, $8, $9, $10::bigint, $11, $12::timestamptz, $13, $14::date, $15::date, $16) RETURNING entry_id`, [ws, row.kind, row.asset, `${row.period}-01`, row.family, row.minor, row.currency, row.source, row.state, row.supersedes ? entries.get(row.supersedes)! : null, row.note, row.recordedAt, `demo:${row.key}`, row.coverageStart ?? null, row.coverageEnd ?? null, row.coverageComplete ?? null]);
    entries.set(row.key, written!.entry_id);
  }
  // The ad network's daily estimates reported by the cutoff, as one synthetic
  // history run per site; the hosted scheduler's ad revenue lane continues it.
  for (const site of scenario.manifest.adSites) {
    const days = scenario.adRevenue.filter(day => day.asset === site.asset);
    if (days.length === 0) continue;
    await tx.execute('INSERT INTO noticeos.mediavine_sites (workspace_id, site_id, asset_id) VALUES ($1::uuid, $2, $3)', [ws, site.siteId, site.asset]);
    const total = days.reduce((sum, day) => sum + day.minor, 0);
    const runId = `${site.siteId}-history`;
    await tx.execute(`INSERT INTO noticeos.mediavine_runs (workspace_id, run_id, asset_id, site_id, start_date, end_date, attempted_at, outcome, summary_minor, daily_minor, difference_minor)
      VALUES ($1::uuid, $2, $3, $4, $5::date, $6::date, $7::timestamptz, 'success', $8::bigint, $8::bigint, 0)`,
    [ws, runId, site.asset, site.siteId, days[0]!.date, days.at(-1)!.date, days.at(-1)!.recordedAt, total]);
    await tx.execute(`INSERT INTO noticeos.revenue_observations (workspace_id, asset_id, source, account_ref, revenue_date, amount_minor, currency, run_ref, recorded_at)
      SELECT $1::uuid, $2, $3, $4, v.date, v.minor, 'USD', $5, v.recorded
        FROM unnest($6::date[], $7::bigint[], $8::timestamptz[]) WITH ORDINALITY AS v(date, minor, recorded, n) ORDER BY v.n`,
    [ws, site.asset, MEDIAVINE_REVENUE_SOURCE, site.siteId, runId, days.map(day => day.date), days.map(day => day.minor), days.map(day => day.recordedAt)]);
  }
  // The subscription site's daily income, as the subscriptions collector
  // records each completed day; the hosted simulator continues it.
  for (const site of scenario.manifest.subscriptionSites) {
    const days = scenario.subscriptionDays.filter(day => day.asset === site.asset);
    if (days.length === 0) continue;
    const composition = days.map(day => demoStripeSales(day.minor, day.date));
    await tx.execute(`INSERT INTO noticeos.revenue_observations (workspace_id, asset_id, source, account_ref, revenue_date, amount_minor, currency, run_ref, recorded_at,
        sales_minor, refunds_minor, fees_minor, payment_count, refund_count)
      SELECT $1::uuid, $2, $3, $4, v.date, v.minor, 'USD', $5, v.recorded, v.sales, v.refunds, v.fees, v.payments, v.refund_count
        FROM unnest($6::date[], $7::bigint[], $8::timestamptz[], $9::bigint[], $10::bigint[], $11::bigint[], $12::int[], $13::int[])
          WITH ORDINALITY AS v(date, minor, recorded, sales, refunds, fees, payments, refund_count, n) ORDER BY v.n`,
    [ws, site.asset, STRIPE_REVENUE_SOURCE, site.account, `${site.account}-history`, days.map(day => day.date), days.map(day => day.minor), days.map(day => day.recordedAt),
      composition.map(day => day.salesMinor), composition.map(day => day.refundsMinor), composition.map(day => day.feesMinor), composition.map(day => day.payments), composition.map(day => day.refunds)]);
    for (const day of days.slice(-120)) {
      await tx.execute(`INSERT INTO noticeos.stripe_subscription_snapshots (workspace_id, asset_id, account_ref, observed_at, snapshot)
        VALUES ($1::uuid, $2, $3, $4::timestamptz, $5::jsonb)`,
        [ws, site.asset, site.account, day.recordedAt, JSON.stringify(stripeSnapshotRecord(demoStripeSnapshot(day.date, scenario.manifest.referenceDate), day.recordedAt))]);
    }
  }
  const reports = new Map<string, bigint>();
  for (const pulse of scenario.pulses) {
    const envelope = { asset: pulse.asset, generatedAt: pulse.generatedAt, capabilities: pulse.capabilities, metrics: pulse.metrics };
    const [written] = await tx.query<{ pulse_id: bigint }>(`INSERT INTO noticeos.pulses (workspace_id, asset_id, pulse_date, generated_at, received_at, capabilities, envelope)
      VALUES ($1::uuid, $2, $3::date, $4::timestamptz, $4::timestamptz, $5::jsonb, $6::json) RETURNING pulse_id`, [ws, pulse.asset, pulse.date, pulse.generatedAt, JSON.stringify(pulse.capabilities), JSON.stringify(envelope)]);
    reports.set(`${pulse.asset}/${pulse.date}`, written!.pulse_id);
  }
  const { stories: { repair, problem }, dip } = scenario.manifest;
  const included = (id: string) => scenario.assets.some(asset => asset.id === id);
  for (const story of [{ asset: repair.asset, date: repair.findingDate, resolvedAt: repair.annotationAt }, { asset: problem.asset, date: problem.date, resolvedAt: null }, { asset: dip.asset, date: dip.date, resolvedAt: dip.resolvedAt }]) {
    if (!included(story.asset)) continue;
    const pulse = scenario.pulses.find(p => p.asset === story.asset && p.date === story.date)!;
    for (const verdict of demoPulseVerdicts(scenario, pulse, evaluatePulse)) {
      if (verdict.outcome !== 'fired' || !verdict.flag) continue;
      await tx.execute(`INSERT INTO noticeos.flags (workspace_id, asset_id, pulse_id, fired_at, severity, kind, metric, message, rule_id, rule_inputs, resolved_at)
        VALUES ($1::uuid, $2, $3::bigint, $4::timestamptz, $5, $6, $7, $8, $9, $10::jsonb, $11::timestamptz)`, [ws, story.asset, reports.get(`${story.asset}/${story.date}`)!, pulse.generatedAt, verdict.flag.severity, verdict.flag.kind, verdict.flag.metric, verdict.flag.message, verdict.ruleId, JSON.stringify(verdict.inputs), story.resolvedAt]);
    }
  }
  // Each site's weekly codebase reports, numbered by the store as they are
  // written, and the flags the released codebase rules raised on them.
  const codebaseReports = demoCodebaseReports(scenario);
  const numbers: number[] = [];
  for (const report of codebaseReports) {
    const { envelope } = report;
    const [written] = await tx.query<{ report_number: string | number }>(`INSERT INTO noticeos.codebase_reports (workspace_id, asset_id, report_date, revision, commit, ref, generated_at, received_at, envelope)
      VALUES ($1::uuid, $2, $3::date, 1, $4, $5, $6::timestamptz, $7::timestamptz, $8::json) RETURNING report_number`,
    [ws, report.asset, report.date, envelope.repository.commit, envelope.repository.ref, envelope.generatedAt, report.receivedAt, JSON.stringify(envelope)]);
    numbers.push(Number(written!.report_number));
  }
  const codebaseFlags = demoCodebaseVerdicts(codebaseReports, codebaseRules, numbers);
  for (const flag of codebaseFlags) {
    await tx.execute(`INSERT INTO noticeos.flags (workspace_id, asset_id, pulse_id, fired_at, severity, kind, metric, message, rule_id, rule_inputs, resolved_at)
      VALUES ($1::uuid, $2, NULL, $3::timestamptz, $4, $5, $6, $7, $8, $9::jsonb, $10::timestamptz)`, [ws, flag.asset, flag.firedAt, flag.severity, flag.kind, flag.metric, flag.message, flag.ruleId, JSON.stringify(flag.inputs), flag.resolvedAt]);
  }
  await fillAlertCounts(tx, cutoff);
  if (included(repair.asset)) {
    await tx.execute(`INSERT INTO noticeos.annotations (workspace_id, asset_id, at, kind, ref, note, created_at)
      VALUES ($1::uuid, $2, $3::timestamptz, 'deploy', $4, 'Synthetic navigation repair.', $3::timestamptz)`, [ws, repair.asset, repair.annotationAt, repair.ref]);
    await tx.execute(`INSERT INTO noticeos.watch_windows (workspace_id, window_id, asset_id, ref_kind, ref, metric_integration, metric, registered_at, baseline_start, baseline_end, check_offsets, thresholds, note, created_at, readback_bead)
      VALUES ($1::uuid, $2, $3, 'annotation', $4, 'ga4', 'sessions', $5::timestamptz, $6::date, $7::date, ARRAY[28], $8::jsonb, 'Brief navigation repair', $5::timestamptz, $9)`, [ws, repair.watchId, repair.asset, repair.ref, repair.registeredAt, repair.baselineStart, repair.baselineEnd, JSON.stringify({ ship: { direction: 'up', min_delta_pct: 10 }, kill: { direction: 'down', min_delta_pct: 10 } }), repair.readbackTaskId]);
  }
  // The recipe site's shipped change and its still-counting comparison, and
  // the outdoor guide's redesign, whose comparison the evaluator reads at seed.
  const { ship, slide, fix, dependencyCleanup } = scenario.manifest;
  const thresholds = JSON.stringify({ ship: { direction: 'up', min_delta_pct: 10 }, kill: { direction: 'down', min_delta_pct: 10 } });
  for (const change of [{ ...ship, note: 'Made recipe pages load faster.', bet: 'Faster recipe pages' }, { ...slide, checkOffsets: [28], note: 'Moved directions above the map on trail pages.', bet: 'Trail page redesign' }]) {
    if (!included(change.asset)) continue;
    await tx.execute(`INSERT INTO noticeos.annotations (workspace_id, asset_id, at, kind, ref, note, created_at)
      VALUES ($1::uuid, $2, $3::timestamptz, 'deploy', $4, $5, $3::timestamptz)`, [ws, change.asset, change.annotationAt, change.ref, change.note]);
    await tx.execute(`INSERT INTO noticeos.watch_windows (workspace_id, window_id, asset_id, ref_kind, ref, metric_integration, metric, registered_at, baseline_start, baseline_end, check_offsets, thresholds, note, created_at, readback_bead)
      VALUES ($1::uuid, $2, $3, 'annotation', $4, 'ga4', 'sessions', $5::timestamptz, $6::date, $7::date, $8::int[], $9::jsonb, $11, $5::timestamptz, $10)`, [ws, change.watchId, change.asset, change.ref, change.registeredAt, change.baselineStart, change.baselineEnd, change.checkOffsets, thresholds, change.readbackTaskId, change.bet]);
  }
  // Pinwell's save repair shipped hours ago; no comparison is registered on
  // visits for a fix to saving.
  await tx.execute(`INSERT INTO noticeos.annotations (workspace_id, asset_id, at, kind, ref, note, created_at)
    VALUES ($1::uuid, $2, $3::timestamptz, 'deploy', $4, 'Fixed the error when saving a source.', $3::timestamptz)`, [ws, fix.asset, fix.annotationAt, fix.ref]);
  await tx.execute(`INSERT INTO noticeos.annotations (workspace_id, asset_id, at, kind, ref, note, created_at)
    VALUES ($1::uuid, $2, $3::timestamptz, 'deploy', NULL, 'Removed unused files after a library update.', $3::timestamptz)`, [ws, dependencyCleanup.asset, dependencyCleanup.annotationAt]);
  return { bankingReadings: 1, assets: scenario.assets.length, daily: scenario.daily.length, pulses: scenario.pulses.length, codebaseReports: codebaseReports.length, codebaseFlags: codebaseFlags.length, ledger: scenario.ledger.length, adDays: scenario.adRevenue.length, subscriptionDays: scenario.subscriptionDays.length, watchStatus: 'registered' };
}
