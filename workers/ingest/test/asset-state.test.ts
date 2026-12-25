import { env } from 'cloudflare:test';
import { afterEach, describe, expect, it } from 'vitest';
import { writeAssetColumn } from '../src/asset-state.js';
import { OPERATOR_TOKEN } from './fixtures.js';
import { call, pgRows } from './helpers.js';
import { changeSites, storeSites, siteInStore } from './sites';

// These tests edit seeded sites and restore their fixture state after each test.
const SEEDED = {
  'meadow.example': { status: 'onboarding', sense_only: 0, display_name: 'Meadow Board' },
  'ferns.example': { status: 'pre-launch', sense_only: 1, display_name: 'Fern Index' },
} as const;
const SEEDED_AT = '2026-07-05T00:00:00.000Z';

afterEach(async () => {
  for (const [id, row] of Object.entries(SEEDED)) {
    await changeSites([id], { status: row.status, senseOnly: row.sense_only, displayName: row.display_name, updatedAt: SEEDED_AT });
  }
});

interface StateBody {
  asset?: string;
  known?: boolean;
  columns?: { status: string; sense_only: number; display_name: string } | null;
  updatedAt?: string | null;
  updated?: boolean;
  column?: string;
  value?: string | number;
  error?: string;
  detail?: string;
  issues?: { path: string; code: string; message: string }[];
}

function headers(token: string | null): Record<string, string> {
  return token ? { authorization: `Bearer ${token}` } : {};
}

async function read(
  asset: string,
  token: string | null = OPERATOR_TOKEN,
): Promise<{ status: number; body: StateBody }> {
  const res = await call(
    new Request(`https://ingest.local/api/asset-state?asset=${encodeURIComponent(asset)}`, {
      headers: headers(token),
    }),
  );
  return { status: res.status, body: (await res.json()) as StateBody };
}

async function edit(
  body: unknown,
  token: string | null = OPERATOR_TOKEN,
): Promise<{ status: number; body: StateBody }> {
  const res = await call(
    new Request('https://ingest.local/api/asset-state', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers(token) },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  );
  return { status: res.status, body: (await res.json()) as StateBody };
}

/** The stored row for `asset`. */
async function stored(asset: string) {
  const row = await siteInStore(asset);
  return row && { status: row.status, sense_only: row.sense_only, display_name: row.display_name, updated_at: row.updated_at };
}

describe('GET /api/asset-state — the expect guard reads through the runtime', () => {
  it('rejects a read with no operator token (401)', async () => {
    expect((await read('meadow.example', null)).status).toBe(401);
    expect((await read('meadow.example', 'nope')).status).toBe(401);
  });

  it('answers every sanctioned column and nothing else', async () => {
    const { status, body } = await read('meadow.example');
    expect(status).toBe(200);
    expect(body).toEqual({
      asset: 'meadow.example',
      known: true,
      columns: { status: 'onboarding', sense_only: 0, display_name: 'Meadow Board' },
      updatedAt: SEEDED_AT,
    });
  });

  it('refuses a missing or malformed asset id (400)', async () => {
    expect((await read('')).status).toBe(400);
    expect((await read('NOT VALID')).status).toBe(400);
  });

  // A 404 would abort a whole `config:apply` run with a transport error. The
  // guard asked what the store holds, and "no such asset" is the answer — the
  // CLI renders it `(absent)` and reports the op as a mismatch to re-stage.
  it('answers known:false for a property the store does not have (200)', async () => {
    const { status, body } = await read('not-a-property.test');
    expect(status).toBe(200);
    expect(body).toEqual({
      asset: 'not-a-property.test',
      known: false,
      columns: null,
      updatedAt: null,
    });
  });
});

describe('asset column writes compare their expected value atomically', () => {
  it('allows only one of two concurrent edits based on the same stored value', async () => {
    const results = await Promise.all([
      edit({ asset: 'meadow.example', column: 'display_name', value: 'First saved name', expect: 'Meadow Board' }),
      edit({ asset: 'meadow.example', column: 'display_name', value: 'Second saved name', expect: 'Meadow Board' }),
    ]);
    expect(results.map(result => result.status).sort()).toEqual([200, 409]);
    const winner = results.find(result => result.status === 200)!;
    const conflict = results.find(result => result.status === 409)!;
    expect(conflict.body).toMatchObject({ error: 'expect_mismatch', column: 'display_name', current: winner.body.value });
    expect((await stored('meadow.example'))?.display_name).toBe(winner.body.value);
  });
});

describe('POST /api/asset-state — the door', () => {
  // This route must not be an unauthenticated store edit.
  it('rejects an edit with no operator token (401)', async () => {
    const { status, body } = await edit({ asset: 'meadow.example', column: 'status', value: 'live' }, null);
    expect(status).toBe(401);
    expect(body.error).toBe('unauthorized');
    expect(await stored('meadow.example')).toMatchObject({ status: 'onboarding' });
  });

  it('rejects a wrong operator token (401)', async () => {
    expect(
      (await edit({ asset: 'meadow.example', column: 'status', value: 'live' }, 'nope')).status,
    ).toBe(401);
    expect(await stored('meadow.example')).toMatchObject({ status: 'onboarding' });
  });

  it('refuses a body that is not a JSON object (400/422)', async () => {
    expect((await edit('not json')).status).toBe(400);
    expect((await edit([1, 2, 3])).status).toBe(422);
  });
});

describe('POST /api/asset-state — what it will edit', () => {
  // db/README sanctions `status`, `sense_only` and `display_name`; every other
  // column is identity or entity metadata.
  it('refuses a column db/README does not sanction (422)', async () => {
    for (const column of ['domain', 'is_os', 'id', 'created_at', 'updated_at']) {
      const { status, body } = await edit({ asset: 'meadow.example', column, value: 'x' });
      expect(status).toBe(422);
      expect(body.error).toBe('validation');
      expect((body.issues ?? []).map((issue) => issue.path)).toContain('column');
    }
    expect(await stored('meadow.example')).toMatchObject({
      status: 'onboarding',
      sense_only: 0,
      updated_at: SEEDED_AT,
    });
  });

  it('refuses a status outside the lifecycle enum (422)', async () => {
    const { status, body } = await edit({
      asset: 'meadow.example',
      column: 'status',
      value: 'shipping',
    });
    expect(status).toBe(422);
    expect((body.issues ?? []).map((issue) => issue.path)).toContain('value');
    expect(await stored('meadow.example')).toMatchObject({ status: 'onboarding' });
  });

  it('refuses a sense_only that is not 0 or 1 (422)', async () => {
    for (const value of [2, -1, true, '1', null, 0.5]) {
      const { status, body } = await edit({ asset: 'meadow.example', column: 'sense_only', value });
      expect(status).toBe(422);
      expect((body.issues ?? []).map((issue) => issue.path)).toContain('value');
    }
    expect(await stored('meadow.example')).toMatchObject({ sense_only: 0 });
  });

  it('refuses a missing or malformed asset (422)', async () => {
    expect(
      ((await edit({ column: 'status', value: 'live' })).body.issues ?? []).map((i) => i.path),
    ).toContain('asset');
    expect(
      (await edit({ asset: 'NOT VALID', column: 'status', value: 'live' })).body.issues,
    ).toMatchObject([{ path: 'asset', code: 'invalid_value' }]);
  });

  it('refuses a property the store does not know (422 unknown_asset)', async () => {
    const { status, body } = await edit({
      asset: 'not-a-property.test',
      column: 'status',
      value: 'live',
    });
    expect(status).toBe(422);
    expect(body.error).toBe('unknown_asset');
    expect(body.detail).toBe('not-a-property.test');
  });

  it("refuses a name for the OS's own row, and leaves the stored value alone", async () => {
    const os = (await storeSites()).find((site) => site.is_os === 1);
    const before = await stored(os!.id);
    const { status, body } = await edit({ asset: os!.id, column: 'display_name', value: 'Something else' });
    expect(status).toBe(422);
    expect(body.error).toBe('validation');
    expect(body.issues).toMatchObject([
      { path: 'column', code: 'fixed' },
    ]);
    expect(await stored(os!.id)).toEqual(before);
  });
});

describe('POST /api/asset-state — what it stores', () => {
  it.each(['baselining', 'live'])('rejects a manual active stage %s without changing the row', async (value) => {
    const { status, body } = await edit({ asset: 'meadow.example', column: 'status', value });
    expect(status).toBe(422);
    expect(body.issues?.[0]?.code).toBe('derived');
    expect(await stored('meadow.example')).toMatchObject({ status: 'onboarding', updated_at: SEEDED_AT });
  });

  it('records an archive decision and stamps updated_at', async () => {
    const { status, body } = await edit({ asset: 'meadow.example', column: 'status', value: 'retired' });
    expect(status).toBe(200);
    expect(await stored('meadow.example')).toMatchObject({ status: 'retired', updated_at: body.updatedAt });
  });

  it('resumes monitoring without restoring an assigned progress stage', async () => {
    await changeSites(['meadow.example'], { status: 'retired' });
    const { status, body } = await edit({ asset: 'meadow.example', column: 'status', value: 'live' });
    expect(status).toBe(200);
    expect(body.value).toBe('onboarding');
    expect(await stored('meadow.example')).toMatchObject({ status: 'onboarding' });
  });

  it('flips the posture flag and leaves the lifecycle alone', async () => {
    const { status, body } = await edit({
      asset: 'meadow.example',
      column: 'sense_only',
      value: 1,
    });
    expect(status).toBe(200);
    expect(body.value).toBe(1);
    expect(await stored('meadow.example')).toMatchObject({ status: 'onboarding', sense_only: 1 });
  });

  it('edits only the asset it was given', async () => {
    await edit({ asset: 'ferns.example', column: 'status', value: 'onboarding' });
    expect(await stored('ferns.example')).toMatchObject({ status: 'onboarding' });
    expect(await stored('meadow.example')).toMatchObject({ status: 'onboarding', sense_only: 0 });
    expect((await stored('northwind.example'))?.updated_at).toBe(SEEDED_AT);
  });

  it('renames the stored asset', async () => {
    const { status, body } = await edit({ asset: 'meadow.example', column: 'display_name', value: 'Meadow Board Pro' });
    expect(status).toBe(200);
    expect(body.value).toBe('Meadow Board Pro');
    expect(await stored('meadow.example')).toMatchObject({ display_name: 'Meadow Board Pro', updated_at: body.updatedAt });
  });
});

describe('a stage move and its timeline event', () => {
  const events = (asset: string) => pgRows<{ at: string; kind: string; ref: string }>(
    `SELECT to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at, kind, ref
       FROM noticeos.annotations WHERE asset_id = $1 AND ref LIKE 'lifecycle:%' ORDER BY annotation_number`, [asset]);

  it('are one save with one timestamp, and nothing else is an event', async () => {
    const before = (await events('meadow.example')).length;
    // Midnight passes between the two saves.
    const archived = '2026-07-14T23:59:59.900Z', restored = '2026-07-15T00:00:00.100Z';
    await writeAssetColumn(env, { asset: 'meadow.example', column: 'status', value: 'retired' }, Date.parse(archived));
    expect((await stored('meadow.example'))?.updated_at).toBe(archived);
    await writeAssetColumn(env, { asset: 'meadow.example', column: 'status', value: 'live' }, Date.parse(restored));
    expect((await stored('meadow.example'))?.updated_at).toBe(restored);
    await writeAssetColumn(env, { asset: 'meadow.example', column: 'status', value: 'onboarding' });
    await writeAssetColumn(env, { asset: 'meadow.example', column: 'sense_only', value: 1 });
    expect((await events('meadow.example')).slice(before)).toEqual([
      { at: archived, kind: 'config', ref: 'lifecycle:onboarding>retired' },
      { at: restored, kind: 'config', ref: 'lifecycle:retired>onboarding' },
    ]);
  });

  it('are both left out when the event cannot be written', async () => {
    const before = await events('meadow.example');
    const refusing = { ...env, STORE: { ...env.STORE, write: (work: Parameters<typeof env.STORE.write>[0]) =>
      env.STORE.write((tx) => work(new Proxy(tx, { get: (target, key) => {
        const value: unknown = Reflect.get(target, key);
        if (key === 'query') return (sql: string, params: never) => sql.includes('INSERT INTO noticeos.annotations')
          ? Promise.reject(new Error('the timeline refused the event')) : target.query(sql, params);
        return typeof value === 'function' ? value.bind(target) : value;
      } }))) } } as unknown as typeof env;
    await expect(writeAssetColumn(refusing, { asset: 'meadow.example', column: 'status', value: 'retired' }))
      .rejects.toThrow('the timeline refused the event');
    expect(await stored('meadow.example')).toMatchObject({ status: 'onboarding', updated_at: SEEDED_AT });
    expect(await events('meadow.example')).toEqual(before);
  });
});

describe('the asset list is read on Postgres', () => {
  it('reads the current stored value for the expect guard', async () => {
    await changeSites(['meadow.example'], { displayName: 'Stored Name' });
    expect((await read('meadow.example')).body.columns?.display_name).toBe('Stored Name');
  });
});
