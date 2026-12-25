import { AssetArchivedError, parsePulseHistory, readReportHistory, shiftDate, writePulse } from '../src/db.js';
import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { ASSET_TOKENS } from './fixtures.js';
import { rollUpAlertDay } from '../src/alert-daily.js';
import { call, insertAnnotation, insertFlag, insertPulse, pgCount, pgRows, reset } from './helpers.js';
import { changeSites, siteInStore } from './sites';

const MEADOW = 'meadow.example';

beforeEach(reset);

function pulseRequest(body: unknown, token?: string): Request {
  return new Request('https://ingest.local/api/pulse', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function validEnvelope(generatedAt = '2026-07-05T03:00:00.000Z') {
  return {
    asset: MEADOW,
    generatedAt,
    capabilities: ['signups', 'plansSaved'],
    metrics: {
      signups: { last24h: 11, avg7d: 9.3, total: 4210 }, // healthy
      plansSaved: { last24h: 0, avg7d: 6.2, total: 1880 }, // fires flow-poisson-low
    },
    flags: [{ severity: 'info', kind: 'milestone', metric: 'signups', msg: '4000 signups' }],
  };
}

async function seedSeasonalHistory(): Promise<void> {
  for (let back = 131; back >= 1; back--) {
    const date = shiftDate('2026-07-05', -back);
    const envelope = validEnvelope(`${date}T03:00:00.000Z`);
    envelope.metrics.signups.last24h = 10;
    envelope.metrics.plansSaved.last24h = 30;
    envelope.flags = [];
    await insertPulse({ asset: MEADOW, date, generatedAt: envelope.generatedAt, receivedAt: envelope.generatedAt, capabilities: envelope.capabilities, envelope });
  }
}

describe('POST /api/pulse — auth', () => {
  it('rejects a request with no bearer token (401)', async () => {
    const res = await call(pulseRequest(validEnvelope()));
    expect(res.status).toBe(401);
  });

  it('rejects a wrong token (401)', async () => {
    const res = await call(pulseRequest(validEnvelope(), 'not-the-token'));
    expect(res.status).toBe(401);
  });

  it('rejects a token for a different/unknown asset (401)', async () => {
    const body = { ...validEnvelope(), asset: 'ghost.site' };
    const res = await call(pulseRequest(body, ASSET_TOKENS[MEADOW]));
    expect(res.status).toBe(401);
  });

  it('rejects a body with no asset id (401)', async () => {
    const res = await call(pulseRequest({ generatedAt: '2026-07-05T03:00:00Z' }, ASSET_TOKENS[MEADOW]));
    expect(res.status).toBe(401);
  });
});

describe('POST /api/pulse — validation', () => {
  it('returns 422 with issues for an authenticated but invalid envelope', async () => {
    const bad = { asset: MEADOW, generatedAt: '2026-07-05T03:00:00Z' }; // no capabilities/metrics
    const res = await call(pulseRequest(bad, ASSET_TOKENS[MEADOW]));
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: string; issues: unknown[] };
    expect(body.error).toBe('unprocessable_entity');
    expect(Array.isArray(body.issues)).toBe(true);
    expect(body.issues.length).toBeGreaterThan(0);
  });

  it('returns 400 for a non-JSON body', async () => {
    const res = await call(pulseRequest('{not json', ASSET_TOKENS[MEADOW]));
    expect(res.status).toBe(400);
  });
});

describe('POST /api/pulse — session exploration', () => {
  const report = {schemaVersion:1,source:'first-party',journeyId:'explore',journeyVersion:1,definitionId:'sections-v1',date:'2026-07-04',timeZone:'UTC',sessionTimeoutMinutes:30,sessions:10,
    surfaces:[{id:'guides',label:'Guides'},{id:'recipes',label:'Recipes'}],paths:[{surfaces:['guides','recipes','guides'],sessions:10,ending:'exit'}]};
  it('stores optional session aggregates verbatim through the existing authenticated report route', async () => {
    const res=await call(pulseRequest({...validEnvelope(),sessionExploration:[report]},ASSET_TOKENS[MEADOW]));
    expect(res.status).toBe(201);
    const [stored]=await pgRows<{reports:string}>(`SELECT (envelope->'sessionExploration')::text AS reports FROM noticeos.current_pulses WHERE asset_id=$1`,[MEADOW]);
    expect(JSON.parse(stored!.reports)).toEqual([report]);
  });
  it('rejects overcounted paths without persisting a report', async () => {
    const res=await call(pulseRequest({...validEnvelope(),sessionExploration:[{...report,sessions:9}]},ASSET_TOKENS[MEADOW]));
    expect(res.status).toBe(422);
    expect(await pgCount(`SELECT count(*) AS n FROM noticeos.pulses WHERE asset_id=$1`,[MEADOW])).toBe(0);
  });
});

describe('POST /api/pulse — write + flag explosion + central rules', () => {
  const legacy = { severity: 'warn', kind: 'anomaly', metric: 'plansSaved', msg: 'last24h 0 vs avg7d 6.2 (rule poisson-24h, P<=0.002)' };

  it('refuses an archived site’s report, stores nothing, and accepts and alerts again after restoration', async () => {
    const original = (await siteInStore(MEADOW))!.status;
    await seedSeasonalHistory();
    const envelope = validEnvelope();
    const reports = () => pgCount('SELECT count(*) AS n FROM noticeos.pulses WHERE asset_id = $1', [MEADOW]);
    const held = await reports();
    try {
      await changeSites([MEADOW], { status: 'retired' });
      const retired = await call(pulseRequest(envelope, ASSET_TOKENS[MEADOW]));
      expect(retired.status).toBe(409);
      expect(await retired.json()).toEqual({ error: 'asset_archived' });
      expect(await reports()).toBe(held);
      expect(await pgCount('SELECT count(*) AS n FROM noticeos.flags WHERE asset_id = $1', [MEADOW])).toBe(0);
      // Another site's report is still accepted.
      const other = { ...validEnvelope(), asset: 'northwind.example', flags: [] };
      expect((await call(pulseRequest(other, ASSET_TOKENS['northwind.example']))).status).toBe(201);

      await changeSites([MEADOW], { status: 'live' });
      const restored = await call(pulseRequest(envelope, ASSET_TOKENS[MEADOW]));
      expect(restored.status).toBe(201);
      expect(await restored.json()).toMatchObject({ envelopeFlags: 1, centralFlags: 1 });
      expect(await pgCount('SELECT count(*) AS n FROM noticeos.flags WHERE asset_id = $1', [MEADOW])).toBe(2);
    } finally {
      await changeSites([MEADOW], { status: original });
    }
  });

  // The route and the nightly fetch share this write, so the refusal holds
  // for a report that reaches it after Archive, whoever sent it.
  it('refuses to write an archived site’s report at the write itself', async () => {
    const original = (await siteInStore(MEADOW))!.status;
    const reports = () => pgCount('SELECT count(*) AS n FROM noticeos.pulses WHERE asset_id = $1', [MEADOW]);
    const held = await reports();
    try {
      await changeSites([MEADOW], { status: 'retired' });
      await expect(writePulse(env, { ...validEnvelope(), flags: [] })).rejects.toBeInstanceOf(AssetArchivedError);
      expect(await reports()).toBe(held);
    } finally {
      await changeSites([MEADOW], { status: original });
    }
  });

  it('suppresses only recognized legacy arithmetic matching the report', async () => {
    const envelope = { ...validEnvelope(), flags: [legacy, { ...legacy, msg: 'Database unavailable' },
      { ...legacy, msg: 'last24h 0 vs avg7d 99.0 (rule poisson-24h, P<=0.001)' }] };
    const res = await call(pulseRequest(envelope, ASSET_TOKENS[MEADOW]));
    expect(((await res.json()) as { envelopeFlags: number }).envelopeFlags).toBe(2);
    const rows = await pgRows<{ message: string; resolved: boolean }>(`SELECT message, resolved_at IS NOT NULL AS resolved FROM noticeos.current_flags WHERE asset_id = $1 AND rule_id = 'asset-declared'`, [MEADOW]);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => !r.resolved)).toBe(true);
  });

  async function oldDeclared(flag = legacy, disposition: string | null = null, until: string | null = null) {
    const envelope = { ...validEnvelope('2026-07-04T03:00:00.000Z'), flags: [flag] };
    const pulseId = await insertPulse({ asset: MEADOW, date: '2026-07-04', generatedAt: envelope.generatedAt, receivedAt: envelope.generatedAt, capabilities: envelope.capabilities, envelope });
    return insertFlag({ asset: MEADOW, pulseId, firedAt: envelope.generatedAt, severity: flag.severity, kind: flag.kind, metric: flag.metric, message: flag.msg,
      ruleId: 'asset-declared', ruleInputs: JSON.stringify({ source: 'envelope', ...flag }), disposition,
      dispositionAt: disposition ? envelope.generatedAt : null, snoozeUntil: until });
  }

  it('retires proven legacy warnings but preserves custom and technical warnings', async () => {
    const old = await oldDeclared();
    const custom = await oldDeclared({ ...legacy, msg: 'last24h 0 vs avg7d 99.0 (rule poisson-24h, P<=0.001)' });
    const technical = await oldDeclared({ ...legacy, severity: 'error', msg: 'Database unavailable' });
    await call(pulseRequest(validEnvelope(), ASSET_TOKENS[MEADOW]));
    const rows = await pgRows<{ number: number; resolved: boolean }>(`SELECT flag_number::int AS number, resolved_at IS NOT NULL AS resolved FROM noticeos.current_flags WHERE flag_number = ANY($1::bigint[]) ORDER BY flag_number`, [[old, custom, technical]]);
    expect(rows).toEqual([{ number: old, resolved: true }, { number: custom, resolved: false }, { number: technical, resolved: false }]);
  });

  it.each([['2099-01-01T00:00:00Z', 0], ['2020-01-01T00:00:00Z', 1]] as const)('honors recognized legacy snooze until %s', async (until, expected) => {
    await seedSeasonalHistory();
    await oldDeclared(legacy, 'snooze', until);
    const res = await call(pulseRequest(validEnvelope(), ASSET_TOKENS[MEADOW]));
    expect(((await res.json()) as { centralFlags: number }).centralFlags).toBe(expected);
  });

  it('does not transfer an unrelated custom-warning snooze', async () => {
    await seedSeasonalHistory();
    await oldDeclared({ ...legacy, msg: 'Database unavailable' }, 'snooze', '2099-01-01T00:00:00Z');
    const res = await call(pulseRequest(validEnvelope(), ASSET_TOKENS[MEADOW]));
    expect(((await res.json()) as { centralFlags: number }).centralFlags).toBe(1);
  });

  it('preserves an active legacy snooze when history cannot judge recovery', async () => {
    const id = await oldDeclared(legacy, 'snooze', '2099-01-01T00:00:00Z');
    await call(pulseRequest(validEnvelope(), ASSET_TOKENS[MEADOW]));
    expect(await pgCount(`SELECT count(*) AS n FROM noticeos.current_flags WHERE flag_number = $1 AND resolved_at IS NULL`, [id])).toBe(1);
  });

  it('preserves a central snooze when the chosen count window changes', async () => {
    await seedSeasonalHistory();
    await insertFlag({ asset: MEADOW, firedAt: '2026-07-04T03:00:00Z', severity: 'warn', kind: 'anomaly', metric: 'plansSaved',
      ruleId: 'flow-lowvol-window', disposition: 'snooze', dispositionAt: '2026-07-04T04:00:00Z', snoozeUntil: '2099-01-01T00:00:00Z' });
    const res = await call(pulseRequest(validEnvelope(), ASSET_TOKENS[MEADOW]));
    expect(((await res.json()) as { centralFlags: number }).centralFlags).toBe(0);
  });

  it('raises no alert until eight complete periods establish a central baseline', async () => {
    const res = await call(pulseRequest(validEnvelope(), ASSET_TOKENS[MEADOW]));
    expect(res.status).toBe(201);
    const body = (await res.json()) as { centralFlags: number };
    expect(body.centralFlags).toBe(0);
    expect(
      await pgCount(
        `SELECT count(*) AS n FROM noticeos.current_flags WHERE asset_id = $1 AND rule_id = 'flow-poisson-low'`,
        [MEADOW],
      ),
    ).toBe(0);
  });

  it('writes the pulse, explodes its flag, and fires against matching weekdays', async () => {
    await seedSeasonalHistory();
    const res = await call(pulseRequest(validEnvelope(), ASSET_TOKENS[MEADOW]));
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      ok: boolean;
      date: string;
      envelopeFlags: number;
      centralFlags: number;
    };
    expect(body.ok).toBe(true);
    expect(body.date).toBe('2026-07-05');
    expect(body.envelopeFlags).toBe(1);
    expect(body.centralFlags).toBe(1);

    expect(await pgCount(`SELECT count(*) AS n FROM noticeos.current_pulses WHERE asset_id = $1`, [MEADOW])).toBe(132);

    // asset-declared milestone flag exploded verbatim
    const [declared] = await pgRows<{ severity: string; kind: string; metric: string }>(
      `SELECT severity, kind, metric FROM noticeos.current_flags WHERE asset_id = $1 AND rule_id = 'asset-declared'`,
      [MEADOW],
    );
    expect(declared).toMatchObject({ severity: 'info', kind: 'milestone', metric: 'signups' });

    // centrally-computed drop flag with mandatory rule_id + rule_inputs
    const [central] = await pgRows<{
      severity: string;
      kind: string;
      metric: string;
      rule_id: string;
      rule_inputs: string;
      pulse_id: number;
    }>(
      `SELECT severity, kind, metric, rule_id, rule_inputs::text AS rule_inputs, pulse_day_number::int AS pulse_id
         FROM noticeos.current_flags
        WHERE asset_id = $1 AND rule_id = 'flow-poisson-low'`,
      [MEADOW],
    );
    expect(central).toMatchObject({ severity: 'warn', kind: 'anomaly', metric: 'plansSaved' });
    expect(central?.pulse_id).toBeTypeOf('number');
    const inputs = JSON.parse(central!.rule_inputs) as {
      observed: number;
      baselinePerDay: number;
      baselineSource: string;
      baselineComparisonDates: string[];
    };
    expect(inputs.observed).toBe(0);
    expect(inputs.baselinePerDay).toBe(30);
    expect(inputs.baselineSource).toBe('same-weekday-8-periods');
    expect(inputs.baselineComparisonDates).toEqual([
      '2026-06-28',
      '2026-06-21',
      '2026-06-14',
      '2026-06-07',
      '2026-05-31', '2026-05-24', '2026-05-17', '2026-05-10',
    ]);
  });

  /** The charts mark the two days a reporting-timezone change distorted, and a
   * mark on one surface invites the same exclusion everywhere. It does not
   * apply here: this cohort is built from stored pulses — the asset's own
   * counters out of its own database — while a reporting timezone is a
   * setting on a provider's property. This pins the boundary. */
  it('keeps a day a reporting-timezone change distorted inside the baseline cohort', async () => {
    await seedSeasonalHistory();
    // The collector's own record of the change, dated to the day the two
    // day-definitions diverged — which is one of the four comparison dates.
    await insertAnnotation({
      asset: MEADOW,
      at: '2026-06-28T00:00:00.000Z',
      kind: 'config',
      ref: 'reporting-time-zone-changed:ga4:America/Los_Angeles->America/New_York',
      note: 'GA4 reporting timezone changed.',
    });

    const res = await call(pulseRequest(validEnvelope(), ASSET_TOKENS[MEADOW]));
    expect(res.status).toBe(201);
    expect(((await res.json()) as { centralFlags: number }).centralFlags).toBe(1);

    const [central] = await pgRows<{ rule_inputs: string }>(
      `SELECT rule_inputs::text AS rule_inputs FROM noticeos.current_flags WHERE asset_id = $1 AND rule_id = 'flow-poisson-low'`,
      [MEADOW],
    );
    const inputs = JSON.parse(central!.rule_inputs) as {
      baselinePerDay: number;
      baselineSampleSize: number;
      baselineComparisonDates: string[];
    };
    // All eight weekdays, the distorted one included, and the same ruler as the
    // run with no annotation filed.
    expect(inputs.baselineComparisonDates).toEqual([
      '2026-06-28',
      '2026-06-21',
      '2026-06-14',
      '2026-06-07',
      '2026-05-31', '2026-05-24', '2026-05-17', '2026-05-10',
    ]);
    expect(inputs.baselineSampleSize).toBe(8);
    expect(inputs.baselinePerDay).toBe(30);
  });

  it('same-day re-push replaces the row and re-derives flags without duplicating', async () => {
    await seedSeasonalHistory();
    const first = await call(pulseRequest(validEnvelope(), ASSET_TOKENS[MEADOW]));
    expect(first.status).toBe(201);
    const second = await call(pulseRequest(validEnvelope(), ASSET_TOKENS[MEADOW]));
    expect(second.status).toBe(201);

    expect(await pgCount(`SELECT count(*) AS n FROM noticeos.current_pulses WHERE asset_id = $1`, [MEADOW])).toBe(132);
    // still exactly one of each derived flag, not two
    expect(
      await pgCount(`SELECT count(*) AS n FROM noticeos.current_flags WHERE asset_id = $1 AND rule_id = 'asset-declared'`, [
        MEADOW,
      ]),
    ).toBe(1);
    expect(
      await pgCount(
        `SELECT count(*) AS n FROM noticeos.current_flags WHERE asset_id = $1 AND rule_id = 'flow-poisson-low'`,
        [MEADOW],
      ),
    ).toBe(1);
  });

  // The first push's untouched alerts stay in the store, replaced; no count
  // reads them.
  it('same-day re-push leaves its replaced alerts out of the nightly open count', async () => {
    await seedSeasonalHistory();
    expect((await call(pulseRequest(validEnvelope(), ASSET_TOKENS[MEADOW]))).status).toBe(201);
    const onePush = await pgCount(
      `SELECT count(*) AS n FROM noticeos.current_flags WHERE asset_id = $1 AND resolved_at IS NULL`,
      [MEADOW],
    );
    expect(onePush).toBeGreaterThan(0);
    expect((await call(pulseRequest(validEnvelope(), ASSET_TOKENS[MEADOW]))).status).toBe(201);

    expect(
      await pgCount(`SELECT count(*) AS n FROM noticeos.flags WHERE asset_id = $1 AND replaced_by_pulse_id IS NOT NULL`, [
        MEADOW,
      ]),
    ).toBe(onePush);
    await rollUpAlertDay(env, Date.now());
    const [day] = await pgRows<{ open: number }>(
      `SELECT open FROM noticeos.alert_daily_counts WHERE asset_id = $1`,
      [MEADOW],
    );
    expect(day?.open).toBe(onePush);
  });

  it('same-day re-push preserves a dispositioned event and does not reopen it', async () => {
    await seedSeasonalHistory();
    const first = await call(pulseRequest(validEnvelope(), ASSET_TOKENS[MEADOW]));
    expect(first.status).toBe(201);
    expect(((await first.json()) as { centralFlags: number }).centralFlags).toBe(1);
    const [central] = await env.STORE.write((tx) =>
      tx.query<{ id: number }>(
        `UPDATE noticeos.flags
            SET disposition = 'ack',
                disposition_at = '2026-07-05T04:00:00.000Z',
                disposition_note = 'Marked read by operator'
          WHERE asset_id = $1 AND rule_id = 'flow-poisson-low'
          RETURNING flag_number::int AS id`,
        [MEADOW],
      ),
    );

    const repush = await call(pulseRequest(validEnvelope(), ASSET_TOKENS[MEADOW]));
    expect(repush.status).toBe(201);
    expect(((await repush.json()) as { centralFlags: number }).centralFlags).toBe(0);
    expect(
      await pgCount(
        `SELECT count(*) AS n FROM noticeos.current_flags
          WHERE flag_number = $1 AND disposition = 'ack'
            AND disposition_note = 'Marked read by operator'`,
        [central!.id],
      ),
    ).toBe(1);
    expect(
      await pgCount(
        `SELECT count(*) AS n FROM noticeos.current_flags
          WHERE asset_id = $1 AND rule_id = 'flow-poisson-low'
            AND disposition IS NULL AND resolved_at IS NULL`,
        [MEADOW],
      ),
    ).toBe(0);
  });

  /** Every other lane's dedup is keyed on (asset, rule, unresolved), so an
   * open flag — snoozed or not — already stops it re-firing. This lane is keyed
   * on `pulse_id`, and a pulse is a new row every night, so without an explicit
   * arm the operator would park a condition at 09:00 and find it back on the
   * board by morning. */
  describe('a condition the operator snoozed is not raised again tonight', () => {
    /**
     * This fixture seeds its OWN weekday history rather than reusing
     * `seedSeasonalHistory`. Proving the suppression needs a later pulse that
     * genuinely WOULD have fired, and with the shared seed the dip under test
     * drags its own baseline under the rule — a green test that proves nothing.
     * A healthy level well clear of the floor keeps the later collapse a
     * collapse.
     */
    const HEALTHY = 50;

    /** One pulse, on a Sunday so every date here shares a seasonal weekday. */
    async function push(date: string, plansSaved: number): Promise<number> {
      const envelope = validEnvelope(`${date}T03:00:00.000Z`);
      envelope.metrics.signups.last24h = 10;
      envelope.metrics.plansSaved.last24h = plansSaved;
      envelope.flags = [];
      const res = await call(pulseRequest(envelope, ASSET_TOKENS[MEADOW]));
      expect(res.status).toBe(201);
      return ((await res.json()) as { centralFlags: number }).centralFlags;
    }

    /** Four healthy Sundays, then a fifth where plansSaved collapses to zero. */
    async function historyThenOneAlert(): Promise<void> {
      for (let back = 131; back >= 1; back--) {
        const date = shiftDate('2026-07-05', -back);
        const envelope = validEnvelope(`${date}T03:00:00.000Z`);
        envelope.metrics.signups.last24h = 10;
        envelope.metrics.plansSaved.last24h = HEALTHY;
        envelope.flags = [];
        await insertPulse({ asset: MEADOW, date, generatedAt: envelope.generatedAt, receivedAt: envelope.generatedAt, capabilities: envelope.capabilities, envelope });
      }
      expect(await push('2026-07-05', 0)).toBe(1);
    }

    /** The flag that alert left, parked until `until`. Returns its id. */
    async function snoozeFlowAlert(until: string): Promise<number> {
      const [row] = await env.STORE.write((tx) =>
        tx.query<{ id: number }>(
          `UPDATE noticeos.flags
              SET disposition = 'snooze',
                  disposition_at = '2026-07-05T04:00:00.000Z',
                  disposition_note = 'Snoozed by operator',
                  snooze_until = $2::timestamptz
            WHERE asset_id = $1 AND rule_id = 'flow-poisson-low'
            RETURNING flag_number::int AS id`,
          [MEADOW, until],
        ),
      );
      return row!.id;
    }

    const openFlowAlerts = () =>
      pgCount(
        `SELECT count(*) AS n FROM noticeos.current_flags
          WHERE asset_id = $1 AND rule_id = 'flow-poisson-low'
            AND disposition IS NULL AND resolved_at IS NULL`,
        [MEADOW],
      );

    it('inserts nothing for the NEXT pulse while the snooze is running', async () => {
      await historyThenOneAlert();
      // Far future, so the assertion does not depend on this machine's clock.
      const parked = await snoozeFlowAlert('2099-01-01T00:00:00.000Z');

      // The next Sunday: a different pulse row, and the same collapse — the
      // test below proves this pulse fires when nothing is parked.
      expect(await push('2026-07-06', 0)).toBe(0);
      expect(await openFlowAlerts()).toBe(0);

      // The parked row is untouched — same id, same silence, same date.
      expect(
        await pgCount(
          `SELECT count(*) AS n FROM noticeos.current_flags
            WHERE flag_number = $1 AND disposition = 'snooze'
              AND snooze_until = '2099-01-01T00:00:00.000Z'`,
          [parked],
        ),
      ).toBe(1);
    });

    it('fires again once the snooze has run out — silence has an end', async () => {
      await historyThenOneAlert();
      await snoozeFlowAlert('2020-01-01T00:00:00.000Z');

      expect(await push('2026-07-06', 0)).toBe(1);
      expect(await openFlowAlerts()).toBe(1);
    });

    it('closes a snoozed flow alert when the metric itself recovers', async () => {
      await historyThenOneAlert();
      const parked = await snoozeFlowAlert('2099-01-01T00:00:00.000Z');

      expect(await push('2026-07-06', HEALTHY)).toBe(0);

      // A snooze says "ask me later", and the metric has answered. Leaving the
      // row parked would hand back a month-old false alarm on its date.
      expect(
        await pgCount(`SELECT count(*) AS n FROM noticeos.current_flags WHERE flag_number = $1 AND resolved_at IS NOT NULL`, [
          parked,
        ]),
      ).toBe(1);
    });

    it('still refuses to close an ACKED alert the same way', async () => {
      await historyThenOneAlert();
      const [acked] = await env.STORE.write((tx) =>
        tx.query<{ id: number }>(
          `UPDATE noticeos.flags SET disposition = 'ack', disposition_at = '2026-07-05T04:00:00.000Z'
            WHERE asset_id = $1 AND rule_id = 'flow-poisson-low' RETURNING flag_number::int AS id`,
          [MEADOW],
        ),
      );

      await push('2026-07-06', HEALTHY);

      // Ack and resolve are the operator saying "done with this"; a lane may
      // not rewrite that. Only the disposition that ASKS TO BE REVISITED is
      // closable by the evidence.
      expect(
        await pgCount(`SELECT count(*) AS n FROM noticeos.current_flags WHERE flag_number = $1 AND resolved_at IS NULL`, [
          acked!.id,
        ]),
      ).toBe(1);
    });
  });

  it('compares a Saturday with prior Saturdays instead of a misleading weekday average', async () => {
    for (let back = 131; back >= 1; back--) {
      const date = shiftDate('2026-07-04', -back);
      const envelope = validEnvelope(`${date}T03:00:00.000Z`);
      envelope.metrics.signups.last24h = 20;
      envelope.metrics.plansSaved.last24h = 20;
      envelope.flags = [];
      await insertPulse({ asset: MEADOW, date, generatedAt: envelope.generatedAt, receivedAt: envelope.generatedAt, capabilities: envelope.capabilities, envelope });
    }

    const saturday = validEnvelope('2026-07-04T03:00:00.000Z');
    saturday.metrics.signups = { last24h: 18, avg7d: 80, total: 4210 };
    saturday.metrics.plansSaved = { last24h: 18, avg7d: 80, total: 1880 };
    saturday.flags = [];
    const res = await call(pulseRequest(saturday, ASSET_TOKENS[MEADOW]));
    expect(res.status).toBe(201);
    expect(((await res.json()) as { centralFlags: number }).centralFlags).toBe(0);
  });

  describe('a report whose count did not cover its day', () => {
    const DAY = { start: '2026-07-04T00:00:00.000Z', end: '2026-07-05T00:00:00.000Z' };
    async function push(plansSaved: number, complete: boolean, date = '2026-07-05') {
      const envelope = validEnvelope(`${date}T03:00:00.000Z`);
      const days = (Date.parse(date) - Date.parse('2026-07-05')) / 86_400_000;
      const moved = (at: string) => new Date(Date.parse(at) + days * 86_400_000).toISOString();
      const res = await call(pulseRequest({ ...envelope, flags: [], metrics: { ...envelope.metrics,
        plansSaved: { last24h: plansSaved, avg7d: 30, total: 1880, period: { start: moved(DAY.start), end: moved(DAY.end), complete } } } }, ASSET_TOKENS[MEADOW]));
      expect(res.status).toBe(201);
      return (await res.json()) as { centralFlags: number; resolvedAnomalies: number };
    }
    const open = () => pgRows<{ id: number }>(
      `SELECT flag_number::int AS id FROM noticeos.current_flags
        WHERE asset_id = $1 AND metric = 'plansSaved' AND rule_id = 'flow-poisson-low' AND resolved_at IS NULL`, [MEADOW]);

    it('raises no alert for it, and one for the same zero measured in full', async () => {
      await seedSeasonalHistory();
      expect(await push(0, false)).toMatchObject({ centralFlags: 0 });
      expect(await open()).toEqual([]);
      expect(await push(0, true)).toMatchObject({ centralFlags: 1 });
    });

    it('leaves the alert of an earlier whole count open, the same day and the next', async () => {
      await seedSeasonalHistory();
      await push(0, true);
      const raised = await open();
      expect(raised).toHaveLength(1);
      expect(await push(30, false)).toMatchObject({ resolvedAnomalies: 0 });
      expect(await open()).toEqual(raised);
      expect(await push(0, false, '2026-07-06')).toMatchObject({ centralFlags: 0, resolvedAnomalies: 0 });
      expect(await open()).toEqual(raised);
      expect(await push(30, true, '2026-07-06')).toMatchObject({ resolvedAnomalies: 1 });
      expect(await open()).toEqual([]);
    });

    it('keeps the whole count of a day that a later incomplete one followed', async () => {
      await push(30, true);
      await push(0, false);
      const rows = await readReportHistory(env, MEADOW, '2026-07-05', '2026-07-06');
      expect(rows).toHaveLength(2);
      expect(parsePulseHistory(rows).get('2026-07-05')!.metrics.plansSaved).toMatchObject({ last24h: 30, period: { complete: true } });
    });
  });

  it('closes an old alert on the count of open alerts, snoozed or not, and raises none', async () => {
    const metrics = ['openFlagsWarn', 'openFlagsInfo'];
    for (const [index, metric] of metrics.entries()) {
      await insertFlag({ asset: MEADOW, firedAt: '2026-07-04T03:00:00.000Z', severity: 'warn', kind: 'anomaly', metric,
        message: 'fewer open alerts', ruleId: 'flow-poisson-low', ruleInputs: '{}',
        ...(index === 0 ? { disposition: 'snooze', dispositionAt: '2026-07-04T04:00:00.000Z', snoozeUntil: '2099-01-01T00:00:00.000Z' } : {}) });
    }
    for (let back = 131; back >= 1; back--) {
      const date = shiftDate('2026-07-05', -back);
      await insertPulse({ asset: MEADOW, date, generatedAt: `${date}T03:00:00.000Z`, receivedAt: `${date}T03:00:00.000Z`, capabilities: metrics,
        envelope: { asset: MEADOW, generatedAt: `${date}T03:00:00.000Z`, capabilities: metrics,
          metrics: Object.fromEntries(metrics.map((metric) => [metric, { last24h: 40, avg7d: 40, total: 40 }])) } });
    }
    const res = await call(pulseRequest({ asset: MEADOW, generatedAt: '2026-07-05T03:00:00.000Z', capabilities: metrics,
      metrics: Object.fromEntries(metrics.map((metric) => [metric, { last24h: 0, avg7d: 0, total: 0 }])) }, ASSET_TOKENS[MEADOW]));
    expect(await res.json()).toMatchObject({ centralFlags: 0, resolvedAnomalies: 2 });
    expect(await pgCount(`SELECT count(*) AS n FROM noticeos.flags WHERE asset_id = $1 AND resolved_at IS NULL`, [MEADOW])).toBe(0);
  });

  it('resolves an older flow anomaly when a new reading arrives', async () => {
    await insertFlag({
      asset: MEADOW,
      firedAt: '2026-07-04T03:00:00.000Z',
      severity: 'warn',
      kind: 'anomaly',
      metric: 'plansSaved',
      message: 'old drop',
      ruleId: 'flow-poisson-low',
      ruleInputs: '{}',
    });

    const res = await call(pulseRequest(validEnvelope(), ASSET_TOKENS[MEADOW]));
    expect(res.status).toBe(201);
    expect(((await res.json()) as { resolvedAnomalies: number }).resolvedAnomalies).toBe(1);
    expect(
      await pgCount(
        `SELECT count(*) AS n FROM noticeos.current_flags
          WHERE asset_id = $1 AND rule_id = 'flow-poisson-low' AND resolved_at IS NULL`,
        [MEADOW],
      ),
    ).toBe(0);
  });
});
