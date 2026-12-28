// The operator notification lane.
//
// Every test here injects its own `fetchImpl` and its own webhook. That is a
// safety rule, not a convenience: a suite that let this lane reach real
// `fetch` with the operator's webhook would deliver test alerts into the
// operator's own channel. The pool does not read the checkout's `.dev.vars`
// (test/test-env.test.ts), and `vitest.config.ts` binds `DISCORD_WEBHOOK_URL`
// to the empty string, so the only webhook any test can reach is one it stored
// itself — and the ones below store `https://discord.test/...`, which resolves
// nowhere.
//
// What is pinned is the design rather than the plumbing: what qualifies, what
// does not, that a recurring condition is said once, and that the record only
// ever claims a message that actually landed.


import { env } from 'cloudflare:test';
import { SYSTEM_NAME } from '@noticeos/contract';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { calendarUpcoming } from '../src/calendar.js';
import { composeMessage, runNotifier } from '../src/notifier.js';
import { recordManualRun, writeJobRuns } from '../src/job-runs.js';
import { checkBackupAlert } from '../src/backup-alerts.js';
import { persistReport } from '../src/mediavine.js';
import { enqueueRevenueNotifications } from '../src/revenue-notifications.js';
import { normalizeReport } from '@noticeos/mediavine';
import { STRIPE_REVENUE_SOURCE } from '@noticeos/contract/revenue-sources';
import { putCredential } from '../src/credentials.js';
import { runScheduledCron } from '../src/dispatch.js';
import { applyConfigOps, forgetConfigCache, seedConfigDocuments } from '../src/config-store.js';
import constantsJson from './fixture-config/constants.json';
import { archiveAsset, asOwner, credentialVerdict, emptyTables, forgetCredentials, insertFlag as storeFlag, insertPulse, pgRows, refuseHealthStates, reset, setConnection, storeSignalRun } from './helpers.js';
import { changeSites, storeSites } from './sites';
import { operatorRevenueClock } from '../../../apps/tower/shared/daily-revenue.js';
import { REVENUE_HISTORY_DAYS } from '../../../apps/tower/shared/revenue-projection.js';
import * as dailyRevenue from '../../../apps/tower/worker/daily-revenue.js';

const { loadRevenueHistories, wallYesterdayRevenue } = dailyRevenue;

const NOW = Date.parse('2026-09-05T13:05:00.000Z');
const HOUR = 3_600_000;
const WEBHOOK = 'https://discord.test/api/webhooks/1/notifier-suite';

interface Posted {
  fetchImpl: typeof fetch;
  posts: { url: string; content: string; allowedMentions: unknown; embeds?: { title: string; description: string }[] }[];
}

function discordFetch(status = 204, headers?: HeadersInit): Posted {
  const posts: Posted['posts'] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const body = JSON.parse(String(init?.body)) as { content: string; allowed_mentions: unknown; embeds?: Posted['posts'][number]['embeds'] };
    posts.push({ url, content: body.content, allowedMentions: body.allowed_mentions, ...body.embeds && { embeds: body.embeds } });
    return new Response(null, { status, headers });
  }) as typeof fetch;
  return { fetchImpl, posts };
}

async function connectDiscord(): Promise<void> {
  await putCredential(env, {
    provider: 'discord',
    fields: { DISCORD_WEBHOOK_URL: WEBHOOK },
  });
}

async function insertFlag(over: {
  asset?: string;
  severity?: string;
  firedAt?: string;
  metric?: string;
  message?: string;
  disposition?: string | null;
  resolvedAt?: string | null;
}): Promise<number> {
  return storeFlag({
    asset: over.asset ?? 'meadow.example',
    firedAt: over.firedAt ?? new Date(NOW - HOUR).toISOString(),
    severity: over.severity ?? 'error',
    kind: 'anomaly',
    metric: over.metric ?? 'pulse',
    message: over.message ?? 'no report received in 26h',
    ruleId: 'ingest-freshness',
    ruleInputs: '{}',
    disposition: over.disposition ?? null,
    resolvedAt: over.resolvedAt ?? null,
  });
}

async function notified(): Promise<{ subject: string; ref: string; condition: string }[]> {
  return pgRows<{ subject: string; ref: string; condition: string }>(
    `SELECT source_kind AS subject, source_ref AS ref, notification_type AS condition
      FROM noticeos.notification_events WHERE state = 'sent' ORDER BY finished_at, source_ref`,
  );
}

// `reset` empties the alerts and what was said about them (Postgres).
beforeEach(reset);
beforeEach(async () => {
  await forgetCredentials();
});

describe('backup alerts', () => {
  const at = (hours: number) => new Date(NOW - hours * HOUR).toISOString();
  const run = (hours: number, outcome: 'ran' | 'failed', job = 'backup') =>
    ({ job, startedAt: at(hours), ms: 1000, outcome, detail: outcome === 'ran' ? null : 'backup-copy:partial-both · backup-failure:taskHub:tasks_changed' });
  const open = () => pgRows<{ message: string }>("SELECT message FROM noticeos.current_flags WHERE rule_id='backup-failed' AND resolved_at IS NULL");
  beforeEach(async () => {
    await emptyTables(['config_changes', 'config_documents']);
    forgetConfigCache();
    await connectDiscord();
  });

  it('records one alert, retries delivery, and resolves only after a full backup despite replay', async () => {
    const failed = { runs: [run(24, 'ran'), run(4, 'failed')] };
    await writeJobRuns(env, failed, NOW);
    const refused = discordFetch(503);
    expect(await runNotifier(env, { nowMs: NOW, fetchImpl: refused.fetchImpl })).toMatchObject({ skipped: 'delivery-failed' });
    expect(await open()).toHaveLength(1);
    await writeJobRuns(env, { runs: [run(3, 'failed'), run(2, 'ran', 'unrelated')] }, NOW);
    const discord = discordFetch();
    expect(await runNotifier(env, { nowMs: NOW + 25 * HOUR, fetchImpl: discord.fetchImpl })).toMatchObject({ sent: 1 });
    expect(discord.posts[0]?.content).toContain('Ntasks changed');
    expect(discord.posts[0]?.content).toContain('Partial copy saved locally');
    expect(discord.posts[0]?.content).toContain('2026-09-04 13:05 UTC');
    const later = NOW + 25 * HOUR;
    await writeJobRuns(env, failed, later);
    expect(await runNotifier(env, { nowMs: later, fetchImpl: discord.fetchImpl, recover: true })).toMatchObject({ sent: 0 });
    expect(await open()).toHaveLength(1);
    await writeJobRuns(env, { runs: [run(-24, 'ran')] }, later);
    await writeJobRuns(env, failed, later);
    expect(await open()).toHaveLength(0);
    expect(discord.posts).toHaveLength(1);
  });

  it('retries only the assigned channel when a backup and a different alert are due together', async () => {
    const id = '86c1d38c-0163-4f00-9589-b3e612674ea5';
    const operations = 'https://fluxer.example.com/api/webhooks/1/fixture';
    await putCredential(env, { provider: 'discord', fields: { DISCORD_WEBHOOK_URL: WEBHOOK, NOTIFICATION_WEBHOOKS: JSON.stringify({
      destinations: [{ id: 'default', label: 'General', format: 'discord', url: WEBHOOK },
        { id, label: 'Operations', format: 'discord', url: operations }],
      routes: { default: 'default', backup: id, sources: id },
    }) } });
    await insertFlag({ message: 'Unrelated issue' });
    await writeJobRuns(env, { runs: [run(4, 'failed')] }, NOW);
    const calls: [string, string][] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const message = JSON.parse(String(init?.body));
      expect(message.allowed_mentions).toEqual({ parse: [] });
      calls.push([String(input), message.content]);
      return new Response(null, { status: String(input) === operations && calls.length <= 2 ? 503 : 204 });
    };
    for (const nowMs of [NOW, NOW, NOW + HOUR]) await runNotifier(env, { nowMs, fetchImpl });
    expect(calls.filter(([url]) => url === WEBHOOK)).toEqual([[WEBHOOK, expect.stringContaining('Unrelated issue')]]);
    expect(calls.filter(([url]) => url === operations)).toEqual(Array(2).fill([operations, expect.stringContaining('Ntasks changed')]));
    expect(await notified()).toHaveLength(2);
  });

  it('resolves on a successful manual recovery and ignores later manual failures', async () => {
    await writeJobRuns(env, { runs: [run(4, 'failed')] }, NOW);
    expect(await open()).toHaveLength(1);
    expect(await recordManualRun(env, { ...run(3, 'ran'), finishedAt: at(2.9) }, NOW)).toBe(true);
    expect(await open()).toHaveLength(0);
    expect(await recordManualRun(env, { ...run(2, 'failed'), finishedAt: at(1.9) }, NOW)).toBe(true);
    await env.STORE.write(tx => checkBackupAlert(tx, NOW));
    expect(await open()).toHaveLength(0);
  });

  it('keeps a missed default backup visible after the first unrelated schedule edit', async () => {
    await seedConfigDocuments(env, { documents: { 'config/constants.json': constantsJson }, actor: 'config:seed' }, NOW - 24 * HOUR);
    await writeJobRuns(env, { runs: [run(11, 'ran')] }, NOW - 10 * HOUR);
    expect(await open()).toHaveLength(0);
    expect(await applyConfigOps(env, { actor: 'operator', ops: [{
      kind: 'file-json-set', file: 'config/constants.json', pointer: '/schedules', expectAbsent: true,
      value: { pull: { enabled: false, cron: '0 8 * * *' } },
    }] }, NOW - 9 * HOUR)).toMatchObject({ ok: true });
    await env.STORE.write(tx => checkBackupAlert(tx, NOW));
    expect(await open()).toHaveLength(1);
  });

  it.each([true, false])('uses the schedule in effect at noon when it was enabled=%s', async enabled => {
    const backup = { enabled, cron: '0 12 * * *' };
    const schedules = { backup };
    await seedConfigDocuments(env, { documents: { 'config/constants.json': {
      ...constantsJson, schedules,
    } }, actor: 'config:seed' }, NOW - 24 * HOUR);
    await writeJobRuns(env, { runs: [run(3, 'ran')] }, NOW - 2 * HOUR);
    const value = { backup: { ...backup, enabled: true }, pull: { enabled: false, cron: '0 8 * * *' } };
    expect(await applyConfigOps(env, { actor: 'operator', ops: [{
      kind: 'file-json-set', file: 'config/constants.json', pointer: '/schedules', expect: schedules, value,
    }] }, NOW - HOUR / 2)).toMatchObject({ ok: true });
    await env.STORE.write(tx => checkBackupAlert(tx, NOW));
    expect(await open()).toHaveLength(enabled ? 1 : 0);
    await env.STORE.write(tx => checkBackupAlert(tx, NOW + 24 * HOUR));
    expect(await open()).toHaveLength(1);
  });

  it.each([true, false])('checks a missed custom schedule when enabled is %s', async enabled => {
    await seedConfigDocuments(env, { documents: { 'config/constants.json': {
      ...constantsJson, schedules: { backup: { enabled, cron: '0 12 * * *' } },
    } }, actor: 'config:seed' }, NOW - 24 * HOUR);
    await writeJobRuns(env, { runs: [run(3, 'ran')] }, NOW - 2 * HOUR);
    await writeJobRuns(env, { runs: [run(1, 'ran', 'unrelated')] }, NOW);
    await env.STORE.write(tx => checkBackupAlert(tx, NOW));
    const discord = discordFetch();
    await runNotifier(env, { nowMs: NOW, fetchImpl: discord.fetchImpl });
    expect(discord.posts).toHaveLength(enabled ? 1 : 0);
    if (enabled) expect(discord.posts[0]?.content).toContain('Scheduled backup did not finish');
  });

  const failedAt = (hours: number, detail: string) => ({ ...run(hours, 'failed'), detail });
  const saved = (hours: number, stage: 'retention' | 'cleanup' | 'offsite') => failedAt(hours, `backup-copy:full-local · backup-failure:${stage}:stage_failed`);

  it('dates the last complete backup by a run that failed only at its cleanup, and stays open until one runs to its end', async () => {
    const night = 9 + 5 / 60;
    await writeJobRuns(env, { runs: [run(31 * 24 + night, 'ran')] }, NOW - 31 * 24 * HOUR);
    for (const nights of [2, 1, 0]) {
      await writeJobRuns(env, { runs: [saved(nights * 24 + night, 'retention')] }, NOW - nights * 24 * HOUR);
      const day = new Date(NOW - nights * 24 * HOUR).toISOString().slice(0, 10);
      expect(await open()).toEqual([{ message: `Cleanup of old backups failed. Last complete backup ${day} 04:00 UTC.` }]);
    }
    const discord = discordFetch();
    await runNotifier(env, { nowMs: NOW, fetchImpl: discord.fetchImpl });
    expect(discord.posts.map(post => post.content)).toEqual([expect.stringContaining('Cleanup of old backups failed. Last complete backup 2026-09-05 04:00 UTC.')]);
    // The next night no backup runs at all.
    await env.STORE.write(tx => checkBackupAlert(tx, NOW + 24 * HOUR));
    expect(await open()).toEqual([{ message: 'Scheduled backup did not finish. Last complete backup 2026-09-05 04:00 UTC.' }]);
    await writeJobRuns(env, { runs: [run(-48 + night, 'ran')] }, NOW + 48 * HOUR);
    expect(await open()).toEqual([]);
  });

  it.each([['fails', 'Operational database failed'], ['is missed', 'Scheduled backup did not finish']])('sends a second message when the backup %s after nights where only the cleanup failed', async (night, cause) => {
    const discord = discordFetch();
    const day = async (days: number, record?: ReturnType<typeof run>) => {
      const now = NOW + days * 24 * HOUR;
      if (record) await writeJobRuns(env, { runs: [record] }, now);
      // The hourly check reads the same night again.
      for (const nowMs of [now, now + HOUR]) {
        await env.STORE.write(tx => checkBackupAlert(tx, nowMs));
        await runNotifier(env, { nowMs, fetchImpl: discord.fetchImpl, recover: true });
      }
      return discord.posts.length;
    };
    const lost = (days: number) => night === 'fails' ? failedAt(9 - 24 * days, 'backup-copy:partial-both · backup-failure:postgres:stage_failed') : undefined;
    await writeJobRuns(env, { runs: [run(33, 'ran')] }, NOW - 24 * HOUR);
    expect(await day(0, saved(9, 'retention'))).toBe(1);
    await env.STORE.write(tx => tx.execute("UPDATE noticeos.flags SET disposition = 'ack', disposition_at = now() WHERE rule_id = 'backup-failed'"));
    expect(await day(1, saved(9 - 24, 'retention'))).toBe(1);
    expect(await day(2, lost(2))).toBe(2);
    expect(discord.posts[1]?.content).toContain(`${cause}. Last complete backup 2026-09-06 04:05 UTC.`);
    expect(await open()).toHaveLength(1);
    expect(await day(3, lost(3))).toBe(2);
    expect(await day(4, saved(9 - 24 * 4, 'retention'))).toBe(2);
    expect(await day(5, lost(5))).toBe(3);
  });

  it('says when the last complete backup is only on this machine, and keeps its date after an incomplete one', async () => {
    await writeJobRuns(env, { runs: [run(57, 'ran'), failedAt(33, `startup catch-up · ${saved(33, 'offsite').detail}`)] }, NOW - 32 * HOUR);
    expect(await open()).toEqual([{ message: 'Offsite copy failed. Last complete backup 2026-09-04 04:05 UTC, only on this machine.' }]);
    await writeJobRuns(env, { runs: [failedAt(9, 'backup-copy:partial-both · backup-failure:postgres:stage_failed')] }, NOW);
    expect(await open()).toEqual([{ message: 'Operational database failed. Last complete backup 2026-09-04 04:05 UTC, only on this machine. Partial copy saved locally and in sync folder.' }]);
  });

  it('infers no missed backup for a workspace the server has never backed up', async () => {
    await writeJobRuns(env, { runs: [run(40, 'ran', 'unrelated')] }, NOW);
    await env.STORE.write(tx => checkBackupAlert(tx, NOW, { onlyIfBackedUpBefore: true }));
    expect(await open()).toHaveLength(0);
    await writeJobRuns(env, { runs: [run(39, 'ran')] }, NOW);
    await env.STORE.write(tx => checkBackupAlert(tx, NOW, { onlyIfBackedUpBefore: true }));
    expect(await open()).toHaveLength(1);
    const discord = discordFetch();
    await runNotifier(env, { nowMs: NOW, fetchImpl: discord.fetchImpl, hideBackups: true, recover: true });
    expect(discord.posts).toHaveLength(0);
    await env.STORE.write(tx => checkBackupAlert(tx, NOW + HOUR, { onlyIfBackedUpBefore: true, hideBackups: true }));
    expect(await open()).toHaveLength(0);
    await env.STORE.write(tx => checkBackupAlert(tx, NOW + 24 * HOUR, { onlyIfBackedUpBefore: true, hideBackups: true }));
    expect(await open()).toHaveLength(0);
  });
});

describe('first daily revenue notifications', () => {
  const collected = Date.parse('2026-09-09T15:00:00Z');
  const revenue = (asset: string, start: string, amounts: number[]) => {
    const end = new Date(Date.parse(start) + (amounts.length - 1) * 86_400_000).toISOString().slice(0, 10);
    return persistReport(env, asset, normalizeReport({
      internalSite: { id: `site-${asset}`, domain: asset, title: asset },
      metricsSummary: { summary: { earnings: 0 } },
      earningsReport: { earnings: amounts.map((amount, index) => ({
        date: new Date(Date.parse(start) + index * 86_400_000).toISOString().slice(0, 10).replaceAll('-', '/'),
        revenue: amount,
      })) },
    }, { start, end }, collected));
  };

  async function enable() {
    // An older installation lacks the key. The Settings write must create it.
    const { discord_mediavine_revenue: _newSetting, ...olderConstants } = constantsJson;
    await seedConfigDocuments(env, { documents: { 'config/constants.json': olderConstants }, actor: 'config:seed' }, NOW);
    const outcome = await applyConfigOps(env, { actor: 'operator', ops: [{
      kind: 'file-json-set', file: 'config/constants.json', pointer: '/discord_mediavine_revenue', expect: false, value: true,
    }] });
    expect(outcome.ok).toBe(true);
  }

  beforeEach(async () => {
    await emptyTables(['config_changes', 'config_documents']);
    forgetConfigCache();
  });
  afterEach(async () => {
    await emptyTables(['config_changes', 'config_documents']);
    forgetConfigCache();
  });

  it('sends the first day per asset with its same-weekday change, month totals and collection time', async () => {
    await connectDiscord();
    await revenue('meadow.example', '2026-09-01', [4, 5, 6, 7, 8, 9, 10]);
    await revenue('northwind.example', '2026-09-01', [8]);
    expect(await queued()).toEqual([]);
    await enable();
    await revenue('meadow.example', '2026-09-07', [11, 6]);
    await revenue('northwind.example', '2026-09-08', [4]);
    await revenue('meadow.example', '2026-09-08', [7]);

    const discord = discordFetch();
    expect(await runNotifier(env, { nowMs: collected, fetchImpl: discord.fetchImpl })).toMatchObject({ sent: 2 });
    expect(discord.posts[0]?.embeds).toEqual(expect.arrayContaining([
      { title: 'Meadow Board', description: `2026-09-08 · **$6.00** · ↑ +50% vs last week · Collected <t:${collected / 1000}:f>\nMonth to date **$56.00** · Projected month **Pending**` },
      expect.objectContaining({ description: expect.stringContaining('**$4.00** · ↓ -50% vs last week') }),
      expect.objectContaining({ description: expect.stringContaining('Month to date **$12.00** · Projected month **Pending**') }),
    ]));
    expect(await notified()).toEqual(expect.arrayContaining([
      { subject: 'asset', ref: 'meadow.example', condition: 'daily-mediavine-revenue' },
      { subject: 'asset', ref: 'northwind.example', condition: 'daily-mediavine-revenue' },
    ]));
    expect(await runNotifier(env, { nowMs: collected + HOUR, fetchImpl: discord.fetchImpl, recover: true })).toMatchObject({ sent: 0 });
    expect(discord.posts).toHaveLength(1);
  });

  it('keeps financial reports on the primary webhook when alerts route separately', async () => {
    const alerts = 'https://alerts.example.com/api/webhooks/1/example';
    const id = '86c1d38c-0163-4f00-9589-b3e612674ea5';
    await putCredential(env, { provider: 'discord', fields: { DISCORD_WEBHOOK_URL: WEBHOOK, NOTIFICATION_WEBHOOKS: JSON.stringify({
      destinations: [{ id: 'default', label: 'General', format: 'discord', url: WEBHOOK },
        { id, label: 'Alerts', format: 'discord', url: alerts }],
      routes: { default: 'default', errors: id },
    }) } });
    await enable();
    await insertFlag({ firedAt: new Date(collected - HOUR).toISOString(), message: 'Missing backup' });
    await revenue('meadow.example', '2026-09-08', [17]);
    const discord = discordFetch();
    for (let i = 0; i < 2; i++) await runNotifier(env, { nowMs: collected, fetchImpl: discord.fetchImpl });
    expect(discord.posts).toHaveLength(2);
    const alert = discord.posts.find(post => post.url === alerts);
    expect(alert?.content).toContain('Missing backup');
    expect(alert?.embeds).toBeUndefined();
    expect(discord.posts.find(post => post.url === WEBHOOK)?.embeds?.[0]?.description).toContain('$17.00');
    expect(await notified()).toHaveLength(2);
  });

  it('delivers revenue details and safe plain text to Slack without Discord markup', async () => {
    const url = 'https://hooks.slack.com/services/fixture';
    await putCredential(env, { provider: 'discord', fields: { DISCORD_WEBHOOK_URL: url } });
    await enable();
    await insertFlag({ firedAt: new Date(collected - HOUR).toISOString(), message: '<!channel> & issue' });
    await revenue('meadow.example', '2026-09-08', [17]);
    const posts: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      expect(String(input)).toBe(url);
      const body = JSON.parse(String(init?.body));
      expect(body).toMatchObject({ mrkdwn: false, unfurl_links: false });
      expect(body.content).toBeUndefined();
      posts.push(body.text);
      return new Response('ok');
    };
    for (let i = 0; i < 2; i++) await runNotifier(env, { nowMs: collected, fetchImpl });
    expect(posts).toEqual(expect.arrayContaining([expect.stringContaining('$17.00'), expect.stringContaining('&lt;!channel&gt; &amp; issue')]));
    expect(posts.join(' ')).toContain(' UTC');
    expect(posts.join(' ')).not.toMatch(/<t:|\*\*/u);
  });

  /** Stripe's ledger rows: payments at their own time, and the span each collection covered. */
  const stripe = (payments: { at: string; amountMinor: number }[], coverage: { from: string; until: string }[], asset = 'meadow.example') =>
    env.STORE.write(async tx => {
      const rows = [
        ...payments.map(({ at, amountMinor }, index) => ({ day: at.slice(0, 10), item: `txn_${index}`, amountMinor, at, from: null, until: null })),
        ...coverage.map(({ from, until }) => ({ day: from.slice(0, 10), item: 'product-day:USD', amountMinor: 0, at: null, from, until })),
      ];
      for (const row of rows) {
        await tx.execute(`INSERT INTO noticeos.revenue_observations
          (workspace_id, asset_id, source, account_ref, revenue_date, item_ref, amount_minor, currency, run_ref, recorded_at, occurred_at, covered_from, covered_until)
          VALUES ($1::uuid, $2, $3, 'acct', $4::date, $5, $6, 'USD', 'run', $7, $8::timestamptz, $9::timestamptz, $10::timestamptz)`,
        [tx.workspaceId, asset, STRIPE_REVENUE_SOURCE, row.day, row.item, row.amountMinor, new Date(collected).toISOString(), row.at, row.from, row.until]);
      }
    });
  /** The site's yesterday as the Wall reads it, from the same store. */
  const wallYesterday = async (asset: string) => {
    const history = (await loadRevenueHistories(env.STORE, {
      now: new Date(collected), days: 30, fallback: operatorRevenueClock('America/Los_Angeles'), assets: [asset], includeSourceDays: true,
    })).get(asset)!;
    return wallYesterdayRevenue(history, '2026-09-09', 'America/Los_Angeles', new Date(collected));
  };
  // Pacific midnights: 2026-09-01, 2026-09-08 and 2026-09-09.
  const FIRST = '2026-09-01T07:00:00Z';
  const YESTERDAY = '2026-09-08T07:00:00Z';
  const TODAY = '2026-09-09T07:00:00Z';

  /** Six weeks of revenue and traffic for two sites: enough for a projection. */
  const forecastHistory = async () => {
    const start = '2026-07-28';
    await revenue('meadow.example', start, Array<number>(42).fill(10));
    await revenue('northwind.example', start, Array<number>(43).fill(2));
    for (const asset of ['meadow.example', 'northwind.example']) {
      await storeSignalRun({
        id: 'forecast-' + asset, asset, integration: 'ga4', finished_at: new Date(collected).toISOString(),
        time_zone: 'America/Los_Angeles', window_start: start, window_end: '2026-09-08',
      }, Array.from({ length: 43 }, (_, index) => ({
        metric: 'sessions', value: 100,
        date: new Date(Date.parse(start) + index * 86_400_000).toISOString().slice(0, 10),
      })));
    }
  };

  it.each([
    { receipts: 0, portfolio: '$370', site: '**$310.00**' },
    { receipts: 1475, portfolio: '$385', site: '**$324.75**' },
  ])('shows the site forecast and portfolio total with $receipts cents of Stripe receipts', async ({ receipts, portfolio, site }) => {
    await connectDiscord();
    await forecastHistory();
    if (receipts) await stripe([{ at: '2026-09-08T18:00:00Z', amountMinor: receipts }], [{ from: FIRST, until: TODAY }]);
    await enable();
    await revenue('meadow.example', '2026-09-08', [20]);

    const discord = discordFetch();
    expect(await runNotifier(env, { nowMs: collected, fetchImpl: discord.fetchImpl })).toMatchObject({ sent: 1 });
    expect(discord.posts[0]?.content).toContain(portfolio);
    expect(discord.posts[0]?.embeds).toMatchObject([{
      title: 'Meadow Board',
      description: expect.stringContaining(`Projected month ${site}`),
    }]);
  });

  it('counts Stripe in the day, the weekly change and the month, as the Wall does', async () => {
    await connectDiscord();
    await stripe([{ at: '2026-09-01T18:00:00Z', amountMinor: 600 }, { at: '2026-09-08T18:00:00Z', amountMinor: 1475 }],
      [{ from: FIRST, until: TODAY }]);
    await revenue('meadow.example', '2026-09-01', [4, 5, 6, 7, 8, 9, 10]);
    await enable();
    await revenue('meadow.example', '2026-09-08', [30.1]);

    const discord = discordFetch();
    expect(await runNotifier(env, { nowMs: collected, fetchImpl: discord.fetchImpl })).toMatchObject({ sent: 1 });
    const [day, sources, month] = discord.posts[0]!.embeds![0]!.description.split('\n');
    expect(await wallYesterday('meadow.example')).toMatchObject({ amountMinor: 4485, complete: true });
    expect(day).toContain('**$44.85** · ↑ +348.5% vs last week');
    expect(sources).toBe('Mediavine Journey ad revenue $30.10 · Stripe subscriptions $14.75');
    expect(month).toContain('Month to date **$99.85**');
  });

  it('names a source with no report for the day and compares the sources it counted', async () => {
    await connectDiscord();
    await stripe([{ at: '2026-09-01T18:00:00Z', amountMinor: 600 }], [{ from: FIRST, until: YESTERDAY }]);
    await revenue('meadow.example', '2026-09-01', [4]);
    await enable();
    await revenue('meadow.example', '2026-09-08', [8]);

    const discord = discordFetch();
    await runNotifier(env, { nowMs: collected, fetchImpl: discord.fetchImpl });
    const [day, sources, month] = discord.posts[0]!.embeds![0]!.description.split('\n');
    expect(day).toContain('**$8.00** · ↑ +100% vs last week');
    expect(sources).toBe('Mediavine Journey ad revenue $8.00 · Stripe subscriptions not reported yet');
    expect(month).toContain('Month to date **$18.00**');
  });

  it('marks a source still collecting the day and leaves out the weekly change', async () => {
    await connectDiscord();
    await stripe([{ at: '2026-09-08T18:00:00Z', amountMinor: 1475 }], [{ from: FIRST, until: '2026-09-08T20:00:00Z' }]);
    await revenue('meadow.example', '2026-09-01', [4]);
    await enable();
    await revenue('meadow.example', '2026-09-08', [8]);

    const discord = discordFetch();
    await runNotifier(env, { nowMs: collected, fetchImpl: discord.fetchImpl });
    const [day, sources] = discord.posts[0]!.embeds![0]!.description.split('\n');
    expect(await wallYesterday('meadow.example')).toMatchObject({ amountMinor: 2275, complete: false });
    expect(day).toContain('**$22.75** · Collected');
    expect(sources).toBe('Mediavine Journey ad revenue $8.00 · Stripe subscriptions $14.75 so far');
  });

  it('keeps the saved figure and the projections when the other sources cannot be read', async () => {
    await connectDiscord();
    await forecastHistory();
    await stripe([{ at: '2026-09-08T18:00:00Z', amountMinor: 1475 }], [{ from: FIRST, until: TODAY }]);
    await enable();
    await revenue('meadow.example', '2026-09-08', [20]);
    // The projection reads a longer history through the same loader. Fail only the breakdown.
    const failed = vi.spyOn(dailyRevenue, 'loadRevenueHistories').mockImplementation((store, options) =>
      options.days < REVENUE_HISTORY_DAYS ? Promise.reject(new Error('unavailable')) : loadRevenueHistories(store, options));

    const discord = discordFetch();
    try {
      expect(await runNotifier(env, { nowMs: collected, fetchImpl: discord.fetchImpl })).toMatchObject({ sent: 1 });
    } finally {
      failed.mockRestore();
    }
    const [day, sources, month] = discord.posts[0]!.embeds![0]!.description.split('\n');
    expect(discord.posts[0]!.content).toContain('$385');
    expect(day).toContain('**$20.00**');
    expect(sources).toBe('Other revenue sources could not be read.');
    expect(month).toContain('Projected month **$324.75**');
  });

  it('uses the source passed by the collector and keeps comparisons in the same currency', async () => {
    await connectDiscord();
    await enable();
    const at = new Date(collected).toISOString();
    await env.STORE.write(async tx => {
      await tx.execute(`INSERT INTO noticeos.revenue_observations
        (workspace_id, asset_id, source, account_ref, revenue_date, amount_minor, currency, run_ref, recorded_at)
        VALUES ($1::uuid, 'meadow.example', $2, 'account', '2026-09-01', 100, 'EUR', 'older', $3),
          ($1::uuid, 'meadow.example', $2, 'account', '2026-09-08', 550, 'USD', 'latest', $3),
          ($1::uuid, 'northwind.example', $2, 'account', '2026-09-08', 650, 'EUR', 'latest', $3)`,
      [tx.workspaceId, STRIPE_REVENUE_SOURCE, at]);
      for (const asset of ['meadow.example', 'northwind.example']) {
        await enqueueRevenueNotifications(tx, {
          asset, source: STRIPE_REVENUE_SOURCE, accountRef: 'account', runId: 'latest', start: '2026-09-08', end: '2026-09-08', batchId: null,
        });
      }
    });
    const discord = discordFetch();
    expect(await runNotifier(env, { nowMs: collected, fetchImpl: discord.fetchImpl })).toMatchObject({ sent: 1 });
    expect(discord.posts[0]?.embeds).toMatchObject([{
      title: 'Meadow Board',
      description: expect.stringMatching(/\*\*\$5\.50\*\* · ⚪ No figure last week.*\nMonth to date \*\*\$5\.50\*\*/u),
    }]);
  });

  it('sends no daily figure for a site archived after it was queued, and still sends the active one beside it', async () => {
    await connectDiscord();
    await enable();
    await revenue('meadow.example', '2026-09-08', [6]);
    await revenue('northwind.example', '2026-09-08', [4]);
    onTestFinished(await archiveAsset('northwind.example'));

    const discord = discordFetch();
    expect(await runNotifier(env, { nowMs: collected, fetchImpl: discord.fetchImpl })).toMatchObject({ sent: 1 });
    expect(discord.posts).toHaveLength(1);
    expect(discord.posts[0]?.embeds?.map((embed) => embed.title)).toEqual(['Meadow Board']);
    expect(await notified()).toEqual([{ subject: 'asset', ref: 'meadow.example', condition: 'daily-mediavine-revenue' }]);
    expect(await pgRows(`SELECT state FROM noticeos.notification_events WHERE source_ref = 'northwind.example'`))
      .toEqual([{ state: 'cancelled' }]);
  });

  it('delivers all new dates from one Mediavine report in one Discord message', async () => {
    await connectDiscord();
    await enable();
    await revenue('meadow.example', '2026-09-07', [11, 6]);

    const discord = discordFetch();
    expect(await runNotifier(env, { nowMs: collected, fetchImpl: discord.fetchImpl })).toMatchObject({ sent: 2 });
    expect(discord.posts).toHaveLength(1);
    expect(discord.posts[0]?.embeds?.map(embed => embed.description.split(' · ').slice(0, 2))).toEqual(
      expect.arrayContaining([['2026-09-07', '**$11.00**'], ['2026-09-08', '**$6.00**']]),
    );
  });
});

describe('what the OS interrupts the operator about', () => {
  it('sends a new open error alert, once, through the stored credential', async () => {
    await connectDiscord();
    const id = await insertFlag({ message: 'no report received in 26h' });
    const discord = discordFetch();

    const first = await runNotifier(env, { nowMs: NOW, fetchImpl: discord.fetchImpl });
    expect(first).toMatchObject({ found: 1, fresh: 1, sent: 1, skipped: null });
    expect(discord.posts).toHaveLength(1);
    expect(discord.posts[0]!.url).toBe(WEBHOOK);
    // The site by the name the Tower shows.
    expect(discord.posts[0]!.content).toContain('Meadow Board');
    expect(discord.posts[0]!.content).toContain('no report received in 26h');
    expect(await notified()).toEqual([
      { subject: 'alert', ref: String(id), condition: 'open-error' },
    ]);

    // THE DEDUPE, which is the whole reason the table exists: the lane runs
    // after events or recovery, and an open condition must not be re-sent.
    const again = await runNotifier(env, {
      nowMs: NOW + HOUR,
      fetchImpl: discord.fetchImpl,
    });
    expect(again).toMatchObject({ fresh: 0, sent: 0, skipped: 'nothing-to-say' });
    expect(discord.posts).toHaveLength(1);
  });

  // The Archive confirmation says alerts stop. The open alert stays recorded.
  it('sends no alert for an archived site and still sends the active one beside it', async () => {
    await connectDiscord();
    onTestFinished(await archiveAsset('northwind.example'));
    const archived = await insertFlag({ asset: 'northwind.example', message: 'archived site went quiet' });
    const active = await insertFlag({ message: 'active site went quiet' });
    const discord = discordFetch();

    expect(await runNotifier(env, { nowMs: NOW, fetchImpl: discord.fetchImpl, recover: true })).toMatchObject({ sent: 1 });
    expect(discord.posts).toHaveLength(1);
    expect(discord.posts[0]!.content).toContain('active site went quiet');
    expect(discord.posts[0]!.content).not.toContain('archived site went quiet');
    expect(await notified()).toEqual([{ subject: 'alert', ref: String(active), condition: 'open-error' }]);
    expect(await pgRows('SELECT resolved_at FROM noticeos.flags WHERE flag_number = $1', [archived]))
      .toEqual([{ resolved_at: null }]);
  });

  // An alert a same-day report retry replaced stays in the store and is
  // nothing to tell the operator.
  it('says nothing about an alert a same-day report retry replaced', async () => {
    await connectDiscord();
    const at = (hoursAgo: number) => new Date(NOW - hoursAgo * HOUR).toISOString();
    const first = await insertPulse({ asset: 'meadow.example', date: at(2).slice(0, 10), receivedAt: at(2) });
    const retry = await insertPulse({ asset: 'meadow.example', date: at(2).slice(0, 10), receivedAt: at(1) });
    await storeFlag({
      asset: 'meadow.example', firedAt: at(2), severity: 'error', kind: 'anomaly', metric: 'signups',
      message: 'replaced by the retry', ruleId: 'flow-poisson-low', pulseId: first, replacedByPulseId: retry,
    });
    const discord = discordFetch();

    expect(await runNotifier(env, { nowMs: NOW, fetchImpl: discord.fetchImpl })).toMatchObject({ found: 0, sent: 0 });
    expect(discord.posts).toEqual([]);
    expect(await notified()).toEqual([]);
  });

  it("names an alert on the OS's own row System, whatever the row stores", async () => {
    await connectDiscord();
    // The notifier names a flag's site from the site list, joined to its
    // alerts (both on Postgres).
    const row = (await storeSites()).find((site) => site.is_os === 1);
    expect(row).toBeDefined();
    const storedName = 'LegacyOS';
    await changeSites([row!.id], { displayName: storedName });
    try {
      await insertFlag({ asset: row!.id, message: 'the runner stopped' });
      const discord = discordFetch();
      await runNotifier(env, { nowMs: NOW, fetchImpl: discord.fetchImpl });
      expect(discord.posts[0]!.content).toContain(SYSTEM_NAME);
      expect(discord.posts[0]!.content).toContain('the runner stopped');
      expect(discord.posts[0]!.content).not.toContain(storedName);
      expect(discord.posts[0]!.content).not.toContain(row!.id);
    } finally {
      await changeSites([row!.id], { displayName: row!.display_name });
    }
  });

  it('stamps the credential from a real delivery, so the card is not only a button', async () => {
    await connectDiscord();
    await insertFlag({});
    await runNotifier(env, { nowMs: NOW, fetchImpl: discordFetch().fetchImpl });
    const stamped = await credentialVerdict('discord');
    expect(stamped?.lastOkAt).toBe(new Date(NOW).toISOString());
    expect(stamped?.lastError).toBeNull();
  });

  it('never sends a warning, an alert the operator has answered, or a resolved one', async () => {
    await connectDiscord();
    await insertFlag({ severity: 'warn', metric: 'signups' });
    await insertFlag({ severity: 'error', metric: 'orders', disposition: 'ack' });
    await insertFlag({
      severity: 'error',
      metric: 'sessions',
      resolvedAt: new Date(NOW).toISOString(),
    });
    const discord = discordFetch();
    const result = await runNotifier(env, { nowMs: NOW, fetchImpl: discord.fetchImpl });
    // A warning is what the desk is for; an answered or closed alert is one the
    // operator has already seen, and interrupting them about it would be arguing.
    expect(result).toMatchObject({ found: 0, sent: 0, skipped: 'nothing-to-say' });
    expect(discord.posts).toHaveLength(0);
  });

  it('does not replay a backlog: only conditions from the last 24 hours', async () => {
    await connectDiscord();
    await insertFlag({ firedAt: new Date(NOW - 30 * HOUR).toISOString(), metric: 'stale' });
    const recent = await insertFlag({ firedAt: new Date(NOW - 2 * HOUR).toISOString() });
    const discord = discordFetch();

    const result = await runNotifier(env, { nowMs: NOW, fetchImpl: discord.fetchImpl });
    expect(result).toMatchObject({ found: 1, sent: 1 });
    expect((await notified()).map((row) => row.ref)).toEqual([String(recent)]);
  });

  it('tells the operator a data source stopped working, once per failure', async () => {
    await connectDiscord();
    await putCredential(env, {
      provider: 'bing-webmaster',
      fields: { BING_WEBMASTER_API_KEY: 'a-key-that-will-be-rejected' },
    });
    const failedAt = new Date(NOW - HOUR).toISOString();
    await setConnection('bing-webmaster', { last_used_at: failedAt, last_error: 'The API key was rejected.' });

    const discord = discordFetch();
    const result = await runNotifier(env, { nowMs: NOW, fetchImpl: discord.fetchImpl });
    expect(result).toMatchObject({ found: 1, sent: 1 });
    expect(discord.posts[0]!.content).toContain('bing-webmaster');
    expect(discord.posts[0]!.content).toContain('The API key was rejected.');
    // The credential is not the secret, and neither is the message.
    expect(discord.posts[0]!.content).not.toContain('a-key-that-will-be-rejected');
    expect(await notified()).toEqual([
      { subject: 'integration', ref: 'bing-webmaster', condition: 'source-failing' },
    ]);

    // Still broken next hour is the SAME failure, not a second one.
    await runNotifier(env, { nowMs: NOW + HOUR, fetchImpl: discord.fetchImpl });
    expect(await notified()).toHaveLength(1);

    // Failed retries stay in one episode, including when their timestamp changes.
    await setConnection('bing-webmaster', { last_used_at: new Date(NOW + 2 * HOUR).toISOString(), last_error: 'Still refused.' });
    await runNotifier(env, { nowMs: NOW + 3 * HOUR, fetchImpl: discord.fetchImpl });
    expect(await notified()).toHaveLength(1);
    await setConnection('bing-webmaster', { last_used_at: new Date(NOW + 4 * HOUR).toISOString(), last_ok_at: new Date(NOW + 4 * HOUR).toISOString(), last_error: null });
    await setConnection('bing-webmaster', { last_used_at: new Date(NOW + 5 * HOUR).toISOString(), last_error: 'Refused again.' });
    await runNotifier(env, { nowMs: NOW + 6 * HOUR, fetchImpl: discord.fetchImpl });
    expect(await notified()).toHaveLength(2);
  });

  it('leaves the key out of a reason an older version saved with its address', async () => {
    await connectDiscord();
    await putCredential(env, { provider: 'bing-webmaster', fields: { BING_WEBMASTER_API_KEY: 'a-key-in-the-address' } });
    await setConnection('bing-webmaster', { last_used_at: new Date(NOW - HOUR).toISOString(),
      last_error: 'Too many redirects.https://ssl.bing.com/webmaster/api.svc/json/GetUserSites?apikey=a-key-in-the-address, https://ssl.b' });
    const discord = discordFetch();
    await runNotifier(env, { nowMs: NOW, fetchImpl: discord.fetchImpl });
    expect(discord.posts[0]!.content).toContain('bing-webmaster stopped working — Too many redirects.');
    expect(discord.posts[0]!.content).not.toContain('a-key-in-the-address');
  });

  it('keeps the webhook address out of the reason when the request itself fails', async () => {
    const lines: unknown[] = [];
    for (const method of ['log', 'warn', 'error'] as const) {
      const spy = vi.spyOn(console, method).mockImplementation((...args) => { lines.push(...args); });
      onTestFinished(() => spy.mockRestore());
    }
    await connectDiscord();
    await insertFlag({});
    const result = await runNotifier(env, { nowMs: NOW,
      fetchImpl: (async () => { throw new TypeError(`Fetch API cannot load: ${WEBHOOK}`); }) as typeof fetch });
    const verdict = await credentialVerdict('discord');
    expect(verdict?.lastError).toBeTruthy();
    expect([...lines, JSON.stringify([result, verdict])].join('\n')).not.toContain('notifier-suite');
  });

  it('records nothing when the delivery fails, so the next tick tries again', async () => {
    await connectDiscord();
    await insertFlag({});
    const rejected = discordFetch(404);
    const first = await runNotifier(env, { nowMs: NOW, fetchImpl: rejected.fetchImpl });
    expect(first).toMatchObject({ fresh: 1, sent: 0, skipped: 'delivery-failed' });
    // The mark on an Alerts row means a message LANDED, so nothing is written.
    expect(await notified()).toEqual([]);
    // And the operator hears about it where they can act: the card's verdict.
    const stamped = await credentialVerdict('discord');
    expect(stamped?.lastError).toContain('404');
    expect(stamped?.lastError).not.toContain(WEBHOOK);

    const retried = discordFetch();
    const second = await runNotifier(env, { nowMs: NOW + HOUR, fetchImpl: retried.fetchImpl });
    expect(second).toMatchObject({ sent: 1 });
    expect(await notified()).toHaveLength(1);
  });

  it('leaves queued notifications unsent when a legacy webhook uses HTTP', async () => {
    await insertFlag({});
    const discord = discordFetch();
    const legacyEnv = { ...env, DISCORD_WEBHOOK_URL: WEBHOOK.replace(/^https:/, 'http:') };
    const result = await runNotifier(legacyEnv, { nowMs: NOW, fetchImpl: discord.fetchImpl });

    expect(result).toMatchObject({ fresh: 1, sent: 0, skipped: 'delivery-failed' });
    expect(discord.posts).toEqual([]);
    expect(await notified()).toEqual([]);
    expect(await queued()).toMatchObject([{ state: 'pending', attempts: 1 }]);
  });

  it('never reports the notification channel itself as a broken data source', async () => {
    // A message reading "the channel you are reading this in stopped working"
    // is nonsense on arrival. The failed delivery above leaves Discord's own
    // credential Failing, and the retry must carry the ALERT and nothing else.
    await connectDiscord();
    await insertFlag({});
    await runNotifier(env, { nowMs: NOW, fetchImpl: discordFetch(404).fetchImpl });

    const retried = discordFetch();
    const result = await runNotifier(env, { nowMs: NOW + HOUR, fetchImpl: retried.fetchImpl });
    expect(result).toMatchObject({ found: 1, sent: 1 });
    expect((await notified()).map((row) => row.subject)).toEqual(['alert']);
  });

  it('sends nothing when durable delivery intent cannot be claimed', async () => {
    await connectDiscord();
    await insertFlag({});
    const memoryless = { ...env.STORE, write: async () => { throw new Error('fixture: outbox unavailable'); } };
    const discord = discordFetch();
    const result = await runNotifier({ ...env, STORE: memoryless }, { nowMs: NOW, fetchImpl: discord.fetchImpl });
    expect(result).toEqual({ found: 0, fresh: 0, sent: 0, skipped: 'store-unavailable' });
    expect(discord.posts).toHaveLength(0);
    expect(await notified()).toEqual([]);
  });

  it('says nothing at all when no credential is held', async () => {
    await insertFlag({});
    const discord = discordFetch();
    const result = await runNotifier(env, { nowMs: NOW, fetchImpl: discord.fetchImpl });
    expect(result).toMatchObject({ fresh: 1, sent: 0, skipped: 'no-credential' });
    expect(discord.posts).toHaveLength(0);
  });

  it('caps one message and says how many more there were', () => {
    const many = Array.from({ length: 14 }, (_, i) => ({ line: `asset${i} — pulse: no report` }));
    const message = composeMessage(many, many.slice(0, 10));
    expect(message.split('\n')[0]!.match(/\d+/g)).toEqual(['14']);
    expect(message.split('\n').at(-1)!.match(/\d+/g)).toEqual(['4']);
    // Ten lines plus the overflow line plus the heading.
    expect(message.split('\n')).toHaveLength(12);
  });
});

it('keeps successful delivery and dedupe when health recording fails', async () => {
  await connectDiscord();
  await insertFlag({});
  const discord = discordFetch();
  const undo = await refuseHealthStates();
  try {
    const result = await runNotifier(env, { nowMs: NOW, fetchImpl: discord.fetchImpl });
    expect(result).toMatchObject({ sent: 1, skipped: null, monitoringAvailable: false });
    expect(await notified()).toHaveLength(1);
    await runNotifier(env, { nowMs: NOW + HOUR, fetchImpl: discord.fetchImpl });
    expect(discord.posts).toHaveLength(1);
  } finally { await undo(); }
});

async function queued() {
  return pgRows<{ state: string; attempts: number; due: string; lease: string | null; subject: string; ref: string }>(
    `SELECT state, attempts, next_attempt_at AS due, lease_id::text AS lease, source_kind AS subject, source_ref AS ref
       FROM noticeos.notification_events ORDER BY source_ref, occurred_at`,
  );
}

function pauseCredentialRead() {
  let entered: () => void = () => {};
  let release: () => void = () => {};
  const started = new Promise<void>(resolve => { entered = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  const original = env.STORE;
  let blocked = false;
  const store: typeof original = { ...original, read: async work => {
    if (!blocked) { blocked = true; entered(); await released; }
    return original.read(work);
  } };
  return { store, started, release };
}

describe('durable event delivery', () => {
  it('honors the saved pause for an event-triggered dispatch before claiming work', async () => {
    await connectDiscord();
    await insertFlag({});
    await emptyTables(['config_documents']);
    forgetConfigCache();
    try {
      const constants = { ...structuredClone(constantsJson), schedules: { notifications: { enabled: false, cron: '5 * * * *' } } };
      expect(await seedConfigDocuments(env, { documents: { 'config/constants.json': constants }, actor: 'config:seed' }, NOW)).toMatchObject({ ok: true });
      const result = await runScheduledCron('5 * * * *', env, 'event');
      expect(result.outcome).toBe('skipped');
      expect(result.steps?.find(step => step.id === 'notify')?.state).toBe('skipped');
      expect((await queued())[0]).toMatchObject({ state: 'pending', attempts: 0, lease: null });
      expect(await notified()).toEqual([]);
    } finally {
      await emptyTables(['config_documents']);
      forgetConfigCache();
    }
  });

  it('records failed notification delivery as a failed event dispatch', async () => {
    await connectDiscord();
    await insertFlag({ firedAt: new Date().toISOString() });
    const failed = discordFetch(503);
    const intercepted = vi.spyOn(globalThis, 'fetch').mockImplementation(failed.fetchImpl);
    try {
      const result = await runScheduledCron('5 * * * *', env, 'event');
      expect(result.outcome).toBe('failed');
      expect(result.steps?.find(step => step.id === 'notify')?.state).toBe('failed');
      expect(failed.posts).toHaveLength(1);
      expect(await notified()).toEqual([]);
    } finally { intercepted.mockRestore(); }
  });

  it('rechecks acknowledgement after waiting for a credential', async () => {
    await connectDiscord();
    const id = await insertFlag({});
    const gate = pauseCredentialRead();
    const discord = discordFetch();
    const run = runNotifier({ ...env, STORE: gate.store }, { nowMs: NOW, fetchImpl: discord.fetchImpl });
    try {
      await gate.started;
      await env.STORE.write(tx => tx.execute(`UPDATE noticeos.flags SET disposition = 'ack' WHERE flag_number = $1`, [id]));
    } finally { gate.release(); }
    expect(await run).toMatchObject({ sent: 0 });
    expect(discord.posts).toHaveLength(0);
    expect((await queued())[0]!.state).toBe('cancelled');
  });

  it('prevents a consumer whose lease was replaced while reading credentials from sending', async () => {
    await connectDiscord();
    await insertFlag({});
    const gate = pauseCredentialRead();
    const discord = discordFetch();
    const run = runNotifier({ ...env, STORE: gate.store }, { nowMs: NOW, fetchImpl: discord.fetchImpl });
    try {
      await gate.started;
      await env.STORE.write(tx => tx.execute(`UPDATE noticeos.notification_events
        SET lease_id = $1::uuid, lease_until = $2::timestamptz`, [crypto.randomUUID(), new Date(NOW + 300_000).toISOString()]));
    } finally { gate.release(); }
    expect(await run).toMatchObject({ sent: 0 });
    expect(discord.posts).toHaveLength(0);
    expect(await notified()).toEqual([]);
  });

  it('serializes concurrent recovery of a pre-upgrade connection failure', async () => {
    await connectDiscord();
    await putCredential(env, { provider: 'bing-webmaster', fields: { BING_WEBMASTER_API_KEY: 'synthetic-key' } });
    await setConnection('bing-webmaster', { last_used_at: new Date(NOW - HOUR).toISOString(), last_error: 'Synthetic failure' });
    await asOwner('TRUNCATE noticeos.notification_events');
    const discord = discordFetch();
    const results = await Promise.all([
      runNotifier(env, { nowMs: NOW, fetchImpl: discord.fetchImpl, recover: true }),
      runNotifier(env, { nowMs: NOW, fetchImpl: discord.fetchImpl, recover: true }),
    ]);
    expect(results.reduce((sent, result) => sent + result.sent, 0)).toBe(1);
    expect(discord.posts).toHaveLength(1);
    expect(await queued()).toHaveLength(1);
    expect(await notified()).toHaveLength(1);
  });

  it('preserves a connection failure delivered by the previous app during upgrade', async () => {
    await connectDiscord();
    await putCredential(env, { provider: 'bing-webmaster', fields: { BING_WEBMASTER_API_KEY: 'synthetic-key' } });
    await asOwner("UPDATE noticeos.integration_connections SET created_at = '2026-09-05T10:00:00Z' WHERE provider = 'bing-webmaster'");
    const failedAt = new Date(NOW - HOUR).toISOString();
    await setConnection('bing-webmaster', { last_used_at: failedAt, last_error: 'Synthetic failure' });
    expect(await queued()).toHaveLength(1);
    await env.STORE.write(tx => tx.execute(`INSERT INTO noticeos.notifications
      (workspace_id, channel, subject, subject_ref, occurrence, condition, sent_at)
      SELECT workspace_id, channel, 'data-source', source_ref, occurrence, notification_type, $1::timestamptz
      FROM noticeos.notification_events WHERE notification_type = 'source-failing'
      ON CONFLICT DO NOTHING`,
    [new Date(NOW - 30_000).toISOString()]));
    const discord = discordFetch();
    expect(await runNotifier(env, { nowMs: NOW, fetchImpl: discord.fetchImpl })).toMatchObject({ sent: 0 });
    expect(discord.posts).toHaveLength(0);
    expect((await queued())[0]!.state).toBe('sent');
    expect(await notified()).toHaveLength(1);
  });

  it('keeps overflow pending until its own message is delivered', async () => {
    await connectDiscord();
    for (let i = 0; i < 14; i++) await insertFlag({ metric: `metric-${i}` });
    const discord = discordFetch();
    expect(await runNotifier(env, { nowMs: NOW, fetchImpl: discord.fetchImpl })).toMatchObject({ sent: 10 });
    expect(await notified()).toHaveLength(10);
    expect((await queued()).filter(row => row.state === 'pending')).toHaveLength(4);
    expect(discord.posts[0]!.content.split('\n')[0]!.match(/\d+/g)).toEqual(['10']);
    expect(await runNotifier(env, { nowMs: NOW + 1, fetchImpl: discord.fetchImpl })).toMatchObject({ sent: 4 });
    expect(await notified()).toHaveLength(14);
    expect((await queued()).every(row => row.state === 'sent')).toBe(true);
  });

  it('prevents overlapping consumers from sending the same leased batch', async () => {
    await connectDiscord();
    await insertFlag({});
    const discord = discordFetch();
    let entered: () => void = () => {};
    let release: () => void = () => {};
    const started = new Promise<void>(resolve => { entered = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    const first = runNotifier(env, { nowMs: NOW, fetchImpl: async (input, init) => {
      entered();
      await released;
      return discord.fetchImpl(input, init);
    } });
    try {
      await started;
      expect(await runNotifier(env, { nowMs: NOW + 1, fetchImpl: discord.fetchImpl })).toMatchObject({ sent: 0 });
      expect(await notified()).toEqual([]);
    } finally { release(); }
    expect(await first).toMatchObject({ sent: 1 });
    expect(discord.posts).toHaveLength(1);
    expect(await notified()).toHaveLength(1);
  });

  it('reclaims a crashed consumer’s lease only after it expires', async () => {
    await connectDiscord();
    await insertFlag({});
    await env.STORE.write(tx => tx.execute(`UPDATE noticeos.notification_events
      SET lease_id = $1::uuid, lease_until = $2::timestamptz, attempts = 1`,
    [crypto.randomUUID(), new Date(NOW + 120_000).toISOString()]));
    const discord = discordFetch();
    expect(await runNotifier(env, { nowMs: NOW + 119_999, fetchImpl: discord.fetchImpl })).toMatchObject({ sent: 0 });
    expect(discord.posts).toHaveLength(0);
    expect(await runNotifier(env, { nowMs: NOW + 120_000, fetchImpl: discord.fetchImpl })).toMatchObject({ sent: 1 });
    expect((await queued())[0]).toMatchObject({ state: 'sent', attempts: 2, lease: null });
  });

  it('persists retry deadlines and respects Discord’s Retry-After', async () => {
    await connectDiscord();
    await insertFlag({});
    const limited = discordFetch(429, { 'retry-after': '90' });
    expect(await runNotifier(env, { nowMs: NOW, fetchImpl: limited.fetchImpl })).toMatchObject({ skipped: 'delivery-failed' });
    const [pending] = await queued();
    expect(pending).toMatchObject({ state: 'pending', attempts: 1, lease: null });
    const due = Date.parse(pending!.due);
    expect(due).toBeGreaterThanOrEqual(NOW + 90_000);
    expect(due).toBeLessThan(NOW + 91_000);
    expect(await notified()).toEqual([]);
    const discord = discordFetch();
    expect(await runNotifier(env, { nowMs: due - 1, fetchImpl: discord.fetchImpl })).toMatchObject({ sent: 0 });
    expect(discord.posts).toHaveLength(0);
    expect(await runNotifier(env, { nowMs: due, fetchImpl: discord.fetchImpl })).toMatchObject({ sent: 1 });
    expect((await queued())[0]).toMatchObject({ state: 'sent', attempts: 2 });
  });

  it('backs off failed deliveries without marking them notified', async () => {
    await connectDiscord();
    await insertFlag({});
    const failed = discordFetch(503);
    await runNotifier(env, { nowMs: NOW, fetchImpl: failed.fetchImpl });
    const firstDue = Date.parse((await queued())[0]!.due);
    expect(firstDue).toBeGreaterThanOrEqual(NOW + 30_000);
    expect(firstDue).toBeLessThan(NOW + 31_000);
    await runNotifier(env, { nowMs: firstDue, fetchImpl: failed.fetchImpl });
    const secondDue = Date.parse((await queued())[0]!.due);
    expect(secondDue).toBeGreaterThanOrEqual(firstDue + 60_000);
    expect(secondDue).toBeLessThan(firstDue + 61_000);
    expect(await notified()).toEqual([]);
  });

  it.each(['acknowledged', 'resolved'] as const)('cancels an alert %s before delivery', async change => {
    await connectDiscord();
    const id = await insertFlag({});
    await env.STORE.write(tx => tx.execute(change === 'acknowledged'
      ? `UPDATE noticeos.flags SET disposition = 'ack', disposition_at = $2::timestamptz WHERE flag_number = $1`
      : `UPDATE noticeos.flags SET resolved_at = $2::timestamptz WHERE flag_number = $1`, [id, new Date(NOW).toISOString()]));
    const discord = discordFetch();
    expect(await runNotifier(env, { nowMs: NOW, fetchImpl: discord.fetchImpl })).toMatchObject({ sent: 0 });
    expect(discord.posts).toHaveLength(0);
    expect((await queued())[0]).toMatchObject({ state: 'cancelled', lease: null });
    expect(await notified()).toEqual([]);
  });

  it('cancels queued intent when a report retry replaces the alert', async () => {
    await connectDiscord();
    const at = (hoursAgo: number) => new Date(NOW - hoursAgo * HOUR).toISOString();
    const first = await insertPulse({ asset: 'meadow.example', date: at(2).slice(0, 10), receivedAt: at(2) });
    const id = await storeFlag({ asset: 'meadow.example', firedAt: at(2), severity: 'error', kind: 'anomaly',
      metric: 'signups', message: 'superseded reading', ruleId: 'flow-poisson-low', pulseId: first });
    const retry = await insertPulse({ asset: 'meadow.example', date: at(2).slice(0, 10), receivedAt: at(1) });
    await env.STORE.write(tx => tx.execute(`UPDATE noticeos.flags SET replaced_by_pulse_id = $2 WHERE flag_number = $1`, [id, retry]));
    const discord = discordFetch();
    await runNotifier(env, { nowMs: NOW, fetchImpl: discord.fetchImpl });
    expect(discord.posts).toHaveLength(0);
    expect((await queued())[0]).toMatchObject({ state: 'cancelled' });
  });

  it('delivers an escalation even when the original warning is older than the notification horizon', async () => {
    await connectDiscord();
    const id = await insertFlag({ severity: 'warn', firedAt: new Date(NOW - 30 * HOUR).toISOString() });
    await env.STORE.write(tx => tx.execute(`INSERT INTO noticeos.flag_evidence
      (workspace_id, flag_id, observed_at, severity, message)
      SELECT workspace_id, flag_id, $2::timestamptz, 'error', 'Condition escalated'
        FROM noticeos.flags WHERE flag_number = $1`, [id, new Date(NOW - 1_000).toISOString()]));
    const discord = discordFetch();
    expect(await runNotifier(env, { nowMs: NOW, fetchImpl: discord.fetchImpl })).toMatchObject({ sent: 1 });
    expect(discord.posts[0]!.content).toContain('Condition escalated');
  });

  it('cancels an old connection episode after recovery and sends a later failure', async () => {
    await connectDiscord();
    await putCredential(env, { provider: 'bing-webmaster', fields: { BING_WEBMASTER_API_KEY: 'synthetic-key' } });
    await setConnection('bing-webmaster', { last_used_at: new Date(NOW - HOUR).toISOString(), last_error: 'First failure' });
    await setConnection('bing-webmaster', { last_used_at: new Date(NOW - 30_000).toISOString(),
      last_ok_at: new Date(NOW - 30_000).toISOString(), last_error: null });
    await setConnection('bing-webmaster', { last_used_at: new Date(NOW - 1_000).toISOString(), last_error: 'Second failure' });
    const discord = discordFetch();
    expect(await runNotifier(env, { nowMs: NOW, fetchImpl: discord.fetchImpl })).toMatchObject({ sent: 1 });
    expect(discord.posts[0]!.content).toContain('Second failure');
    expect((await queued()).map(row => row.state)).toEqual(['cancelled', 'sent']);
    expect(await notified()).toHaveLength(1);
  });

  it('cancels a calendar failure still waiting to be sent once the feeds read fine', async () => {
    await connectDiscord();
    const feed = 'https://calendar.example.com/work.ics';
    await putCredential(env, { provider: 'calendar', fields: { CALENDAR_FEEDS: JSON.stringify({ work: feed }) } });
    await setConnection('calendar', { last_used_at: new Date(NOW - HOUR).toISOString(), last_error: 'Refused' });
    expect((await queued()).map(row => row.state)).toEqual(['pending']);
    await calendarUpcoming(env, { nowMs: NOW - HOUR / 2, cache: await caches.open(crypto.randomUUID()),
      fetchImpl: async () => new Response('BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n', { headers: { 'content-type': 'text/calendar' } }) });
    const discord = discordFetch();
    expect(await runNotifier(env, { nowMs: NOW, fetchImpl: discord.fetchImpl, recover: true })).toMatchObject({ sent: 0 });
    expect(discord.posts).toHaveLength(0);
    expect((await queued()).map(row => row.state)).toEqual(['cancelled']);
  });

  it('recovers pre-upgrade intent and preserves old successful delivery receipts', async () => {
    await connectDiscord();
    await insertFlag({});
    const old = await insertFlag({ metric: 'previously-notified' });
    await asOwner('TRUNCATE noticeos.notification_events');
    await env.STORE.write(tx => tx.execute(`INSERT INTO noticeos.notifications
      (workspace_id, channel, subject, subject_ref, occurrence, condition, sent_at)
      VALUES ($1::uuid, 'discord', 'alert', $2, '', 'open-error', $3::timestamptz)`,
    [tx.workspaceId, String(old), new Date(NOW - 1000).toISOString()]));
    const discord = discordFetch();
    expect(await runNotifier(env, { nowMs: NOW, fetchImpl: discord.fetchImpl })).toMatchObject({ sent: 0 });
    expect(await runNotifier(env, { nowMs: NOW, fetchImpl: discord.fetchImpl, recover: true })).toMatchObject({ sent: 1 });
    expect(discord.posts).toHaveLength(1);
    expect(discord.posts[0]!.content).not.toContain('previously-notified');
    expect(await notified()).toHaveLength(2);
    expect(await runNotifier(env, { nowMs: NOW + 1, fetchImpl: discord.fetchImpl, recover: true })).toMatchObject({ sent: 0 });
  });

  it('bounds Discord content and disables mentions from alert text', async () => {
    await connectDiscord();
    for (let i = 0; i < 10; i++) await insertFlag({ metric: `metric-${i}`, message: `@everyone\n${'x'.repeat(1000)}` });
    const discord = discordFetch();
    expect(await runNotifier(env, { nowMs: NOW, fetchImpl: discord.fetchImpl })).toMatchObject({ sent: 10 });
    expect(discord.posts[0]!.content.length).toBeLessThanOrEqual(2000);
    expect(discord.posts[0]!.content.split('\n')).toHaveLength(11);
    expect(discord.posts[0]!.allowedMentions).toEqual({ parse: [] });
    expect(await notified()).toHaveLength(10);
  });
});
