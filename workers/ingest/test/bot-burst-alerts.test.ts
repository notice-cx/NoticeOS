import { env } from 'cloudflare:test';
import { botAnswerKey, botMarkNote } from '@noticeos/contract/bot-corrections';
import { botAnswer, type BotGroup, type BotReport } from '@noticeos/contract/bot-detector';
import { botDecisionNote, settleBotBurstAlerts } from '@noticeos/postgres/bot-burst-alerts';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { writeInsightSnapshot } from '../src/insight-snapshots.js';
import { archiveAsset, flagRows, pgCount, pgExecute, pgFirst, reset } from './helpers.js';

const ASSET = 'meadow.example';
const BOT = 'device:chrome:macintosh:1366x1366:en-us';
const DAY = 86_400_000;
const START = Date.parse('2026-07-01T00:00:00Z');
const date = (index: number): string => new Date(START + index * DAY).toISOString().slice(0, 10);
/** The morning after a day, when its first numbers are read. */
const morningAfter = (index: number): number => START + (index + 1) * DAY + 6 * 3_600_000;

beforeEach(async () => {
  await reset();
  await pgExecute(`DELETE FROM noticeos.item_dispositions WHERE asset_id = $1`, [ASSET]);
});

/** When the analysis was made, a minute before it was published. */
const madeAt = (index: number): string => new Date(morningAfter(index) - 60_000).toISOString();

/** 200 visits by people each day, and a bot's on top. */
function report(newest: number, bots: Record<number, number>, over: Partial<BotGroup> = {}): BotReport {
  const days = Array.from({ length: newest + 1 }, (_, index) => ({
    date: date(index), basis: 'devices' as const, visits: 200 + (bots[index] ?? 0), bots: bots[index] ?? 0, unclear: 0, people: 200, notChecked: 0,
    provisional: index > newest - 3, truncated: false,
  }));
  const seen = Object.entries(bots).filter(([index]) => Number(index) <= newest).map(([index, visits]) => ({ date: date(Number(index)), visits, unclear: 0, engaged: 0, version: 145, spread: null }));
  const group: BotGroup = {
    id: BOT, kind: 'device', name: 'Chrome on a Mac', verdict: 'bot', certainty: 'high', leaning: null, why: 'It opened every page once.',
    visits: seen.reduce((sum, day) => sum + day.visits, 0), firstSeen: seen[0]?.date ?? '', lastSeen: seen.at(-1)?.date ?? '', days: seen,
    status: { state: 'active', text: '' }, provisionalDates: [], evidence: [], missing: [],
    pages: { basis: 'unknown', per100: null, text: '', sections: [], examples: [] },
    fix: { text: '', conditions: null, ruleCanFollow: false, catches: 0, othersMatched: 0, sameScreen: 0, affected: '', tests: [] },
    direct: { visits: 0, engaged: 0 },
    technical: { browsers: [], versions: [], operatingSystems: [], screens: [], languages: [], channels: [], pagesPerVisit: null, engagedShare: null, secondsPerVisit: null },
    ...over,
  };
  return {
    version: 1, state: 'ready', detail: '', window: { start: date(0), end: date(newest) }, days, groups: seen.length > 0 ? [group] : [],
    groupsNotListed: { groups: 0, visits: 0 }, crowds: [], notes: [], direct: null, missing: [],
  };
}

async function publish(newest: number, botDetector: unknown, later = 0): Promise<void> {
  const nowMs = morningAfter(newest);
  const result = await writeInsightSnapshot(env, JSON.stringify({
    schemaVersion: 1, asset: ASSET, generatedAt: madeAt(newest), windowStart: date(0), windowEnd: date(newest),
    sourceArchiveCount: 1, items: [], methodology: [], botDetector,
  }), nowMs + later);
  expect(result).toMatchObject({ ok: true });
}

/** A report that is stored without its alerts, as when reading it had failed. */
async function storeOnly(botDetector: BotReport, generatedAt: string): Promise<void> {
  await pgExecute(
    `INSERT INTO noticeos.asset_insight_snapshots (workspace_id, snapshot_id, asset_id, generated_at, source_archive_count, content_sha256, payload)
     SELECT workspace_id, 'insight:' || asset_id || ':' || repeat('a', 24), asset_id, $2::timestamptz, 1, repeat('a', 64), $3::json FROM noticeos.assets WHERE asset_id = $1`,
    [ASSET, generatedAt, JSON.stringify({ botDetector })],
  );
}

async function alerts() {
  return (await flagRows('asset_id = $1 AND rule_id = $2', [ASSET, 'bot-burst'])).map((row) => ({
    open: row.resolved_at === null, severity: row.severity, message: row.message?.replaceAll('\u00a0', ' '),
    inputs: JSON.parse(row.rule_inputs ?? 'null') as Record<string, unknown>,
  }));
}

const say = (id: string, status: 'marked' | 'dismissed', at: number, note: string | null): Promise<unknown> => pgExecute(
  `INSERT INTO noticeos.item_dispositions (workspace_id, asset_id, kind, item_key, status, decided_at, updated_at, note)
   SELECT workspace_id, asset_id, 'finding', $2, $3, $4::timestamptz, $4::timestamptz, $5 FROM noticeos.assets WHERE asset_id = $1`,
  [ASSET, `bot-detector:${id}`, status, new Date(at).toISOString(), note]);

async function correct(status: 'marked' | 'dismissed' | null, at: number, note: string | null = null): Promise<void> {
  await pgExecute(`DELETE FROM noticeos.item_dispositions WHERE asset_id = $1`, [ASSET]);
  if (status) await say(BOT, status, at, note);
  await env.STORE.write((tx) => settleBotBurstAlerts(tx, ASSET, new Date(at).toISOString(), false));
}

describe('a report with a burst of bot visits', () => {
  it('raises one warning, keeps it while the burst lasts, and closes it when the bot is gone', async () => {
    await publish(11, report(11, {}));
    expect(await alerts()).toEqual([]);

    await publish(12, report(12, { 12: 160 }));
    const [first] = await alerts();
    expect(first).toMatchObject({ open: true, severity: 'warn', inputs: { bots: 160, visits: 360, lastObservedAt: madeAt(12), evaluatedAt: new Date(morningAfter(12)).toISOString() } });
    expect(first?.message).toMatch(/^A bot made 44% of the visits on Jul 13 — 160 of 360\. Notice is very sure\. .*still counting Jul 13/);

    // The first day is counted again, and a second one follows.
    await publish(13, report(13, { 12: 190, 13: 300 }));
    expect(await alerts()).toMatchObject([{ open: true, inputs: { from: date(12), to: date(13), bots: 490, lastObservedAt: madeAt(13), evaluatedAt: new Date(morningAfter(13)).toISOString() } }]);

    await publish(21, report(21, { 12: 190, 13: 300 }));
    const closed = await alerts();
    expect(closed).toMatchObject([{ open: false, inputs: { ended: 'ended' } }]);
    // A person reads the alert, so nothing is sent to them about a warning.
    expect(await pgCount(`SELECT count(*) AS n FROM noticeos.notification_events`)).toBe(0);
  });

  it('says nothing twice when the same report is published again', async () => {
    const found = report(12, { 12: 160 });
    await publish(12, found);
    const raised = await alerts();
    expect(raised).toHaveLength(1);
    // A day later it is still the same look at Google's numbers.
    await publish(12, found, DAY);
    expect(await alerts()).toEqual(raised);
    expect(await pgCount(`SELECT count(*) AS n FROM noticeos.flag_evidence`)).toBe(0);
    await publish(13, report(13, { 12: 160 }));
    const confirmed = await alerts();
    expect(confirmed).toMatchObject([{ open: true, inputs: { bots: 160, lastObservedAt: madeAt(13) } }]);
    await publish(13, report(13, { 12: 160 }), DAY);
    expect(await alerts()).toEqual(confirmed);
  });

  it('is as old as the report that raised it, also when that is published late', async () => {
    await publish(12, report(12, { 12: 160 }), 3 * DAY);
    expect(await alerts()).toMatchObject([{ open: true, inputs: { lastObservedAt: madeAt(12), evaluatedAt: new Date(morningAfter(15)).toISOString() } }]);
  });

  it('is confirmed by a new report that opens it again', async () => {
    await publish(12, report(12, { 12: 160 }));
    await publish(13, report(13, {}));
    expect(await alerts()).toMatchObject([{ open: false, inputs: { ended: 'withdrawn', lastObservedAt: madeAt(12) } }]);
    await publish(14, report(14, { 12: 160 }));
    const again = { open: true, inputs: { ended: null, lastObservedAt: madeAt(14), evaluatedAt: new Date(morningAfter(14)).toISOString() } };
    expect(await alerts()).toMatchObject([again]);
    // An answer and its Undo are no new look at Google's numbers.
    await correct('dismissed', morningAfter(14) + 1_000);
    await correct(null, morningAfter(14) + 2_000);
    expect(await alerts()).toMatchObject([again]);
  });

  it('is never checked before the report was made, whatever the clocks say', async () => {
    const ahead = new Date(morningAfter(12)).toISOString();
    await storeOnly(report(12, { 12: 160 }), ahead);
    await env.STORE.write((tx) => settleBotBurstAlerts(tx, ASSET, new Date(morningAfter(12) - 1_000).toISOString(), true));
    expect(await alerts()).toMatchObject([{ open: true, inputs: { lastObservedAt: ahead, evaluatedAt: ahead } }]);
  });

  it('leaves alerts alone without a report it can read, and on an archived site', async () => {
    await publish(12, report(12, { 12: 160 }));
    const before = await alerts();
    await publish(13, undefined);
    await publish(14, { version: 2 });
    expect(await alerts()).toEqual(before);

    onTestFinished(await archiveAsset(ASSET));
    await publish(15, report(15, { 12: 160, 15: 400 }));
    expect(await alerts()).toEqual(before);
  });

  it('keeps the analysis when the alert cannot be written', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    await publish(12, { ...report(12, { 12: 160 }), days: [null] });
    expect(logged.mock.calls.join()).toContain('bot_alerts_failed');
    expect(await alerts()).toEqual([]);
    expect(await pgCount(`SELECT count(*) AS n FROM noticeos.asset_insight_snapshots WHERE asset_id = $1`, [ASSET])).toBe(1);
    logged.mockRestore();
  });
});

describe('a person says what the bot is', () => {
  it('closes the alert, keeps it closed with new data, and opens the same one after Undo', async () => {
    await publish(12, report(12, { 12: 160 }));
    await correct('dismissed', morningAfter(12) + 1_000);
    expect(await alerts()).toMatchObject([{ open: false, message: expect.stringMatching(/^Real people, not a bot/), inputs: { people: true, ended: 'people' } }]);

    await publish(13, report(13, { 12: 160, 13: 300 }));
    expect(await alerts()).toMatchObject([{ open: false }]);

    await correct(null, morningAfter(13) + 1_000);
    // Only the next analysis confirms it.
    expect(await alerts()).toMatchObject([{ open: true, inputs: { bots: 460, people: false, ended: null, lastObservedAt: madeAt(12) } }]);
  });

  it('raises no second alert when many more of the people come later', async () => {
    const seen = report(12, { 12: 160 });
    await publish(12, seen);
    const answer = botAnswer(seen, seen, BOT, 'people');
    await correct('dismissed', morningAfter(12) + 1_000, 'mark' in answer ? botMarkNote(answer.mark) : null);
    await publish(22, report(22, { 12: 160, 22: 170 }));
    await publish(23, report(23, { 12: 160, 22: 170, 23: 900 }));
    expect((await alerts()).map((alert) => alert.open)).toEqual([false]);
  });

  it('writes a reading for a correction only when it changes the alert', async () => {
    await publish(12, report(12, { 12: 160 }));
    const readings = () => pgCount(`SELECT count(*) AS n FROM noticeos.flag_evidence`);
    await correct(null, morningAfter(12) + 1_000);
    expect(await readings()).toBe(0);
    await correct('marked', morningAfter(12) + 2_000);
    expect(await readings()).toBe(1);
    // A correction is no new look at Google's numbers.
    expect(await alerts()).toMatchObject([{ open: true, inputs: { certainty: null, lastObservedAt: madeAt(12) } }]);
  });

  it('follows the newest of two answers that were given about the same device in other rows', async () => {
    const seen = botMarkNote({ from: date(12), to: date(12), busiest: 160, engaged: 0, version: null, spread: null, shown: [160], kinds: [{ code: 'mac' }] });
    await say(`${BOT}:old-version`, 'dismissed', morningAfter(12), seen);
    await say(`${BOT}:short-version`, 'marked', morningAfter(12) + 1_000, seen);
    await publish(12, report(12, { 12: 160 }, { kinds: [{ code: 'mac' }] }));
    expect(await alerts()).toMatchObject([{ open: true, inputs: { bots: 160 } }]);
  });

  it('stores a new answer about two busy times that became one row under the name of that row', async () => {
    const PAGE = 'page:/recipes/soup:';
    const seen = [300, 130, 300];
    const found = report(12, {});
    for (const [step, extra] of seen.entries()) Object.assign(found.days[10 + step]!, { visits: 200 + extra, unclear: extra });
    found.crowds = [{
      id: PAGE + date(10), kind: 'page', from: date(10), to: date(12), page: '/recipes/soup', source: null, title: 'Many visits to /recipes/soup', visits: 730, usual: 0,
      verdict: 'unclear', certainty: null, leaning: null, why: '', evidence: [], missing: [], days: seen.map((extra, step) => ({ date: date(10 + step), extra, unclear: extra })),
      direct: { visits: 0, engaged: 0 }, provisional: false,
    }];
    const sayAbout = (first: number, status: 'marked' | 'dismissed', at: number) => say(PAGE + date(first), status, at,
      botMarkNote({ from: date(first), to: date(12), busiest: 300, engaged: null, version: null, spread: null, shown: seen.slice(first - 10) }));
    await sayAbout(10, 'marked', morningAfter(12));
    await sayAbout(12, 'dismissed', morningAfter(12) + 1_000);
    await publish(12, found);
    const stored = await pgFirst<{ id: string }>(`SELECT snapshot_id AS id FROM noticeos.asset_insight_snapshots WHERE asset_id = $1`, [ASSET]);
    const answer = (first: number) => env.STORE.write((tx) => botDecisionNote(tx, ASSET, botAnswerKey(PAGE + date(first), stored!.id), 'people', stored!.id));
    expect(await answer(10)).toMatchObject({ note: expect.stringContaining(`"from":"${date(10)}","to":"${date(12)}"`), replaced: [] });
    expect(await answer(12)).toEqual({ refused: 'unknown' });
  });

  it('shows the newest reading also when the clock of its writer is behind', async () => {
    await publish(12, report(12, { 12: 160 }));
    await publish(13, report(13, { 12: 160, 13: 300 }));
    await correct('dismissed', morningAfter(10));
    expect(await alerts()).toMatchObject([{ open: false, inputs: { people: true } }]);
  });

  it('leaves an alert that the owner resolved closed', async () => {
    await publish(12, report(12, { 12: 160 }));
    await pgExecute(`UPDATE noticeos.flags SET resolved_at = $1::timestamptz WHERE rule_id = 'bot-burst'`, [new Date(morningAfter(12)).toISOString()]);
    await publish(13, report(13, { 12: 160, 13: 300 }));
    await correct('dismissed', morningAfter(13));
    await correct(null, morningAfter(13) + 1_000);
    expect(await alerts()).toMatchObject([{ open: false, inputs: { people: false } }]);
  });

  it('raises one alert when several writers read the same report at once', async () => {
    await storeOnly(report(12, { 12: 160 }), new Date(morningAfter(12)).toISOString());
    await Promise.all([1, 2, 3].map((step) => env.STORE.write((tx) => settleBotBurstAlerts(tx, ASSET, new Date(morningAfter(12) + step).toISOString(), true))));
    expect(await alerts()).toHaveLength(1);
  });
});
