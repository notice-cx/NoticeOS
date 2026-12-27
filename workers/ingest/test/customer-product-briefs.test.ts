import { env } from 'cloudflare:test';
import { beforeEach, expect, it } from 'vitest';
import { answerProductBrief } from '../../../apps/tower/worker/product-brief.js';
import type { ProductBriefView } from '../../../apps/tower/shared/product-brief.js';
import { recordCustomerHealthHistory } from '../src/customer-site-health';
import { reset } from './helpers.js';

beforeEach(reset);

// A customer workspace has no Tower schedule of its own: its hourly freshness
// check is what revisits a saved brief there.
it('saves a new version of a saved brief after a release, once, and none for a product nobody saved one for', async () => {
  const CREATED = '2026-01-05T00:00:00.000Z', saved = new Date('2026-03-20T09:00:00.000Z');
  await env.STORE.write(async tx => {
    for (const asset of ['kept.example.com', 'unsaved.example.com']) {
      await tx.execute(`INSERT INTO noticeos.assets (workspace_id, asset_id, display_name, domain, status, created_at, updated_at)
        VALUES ($1, $2, $2, $2, 'live', $3::timestamptz, $3::timestamptz)`, [tx.workspaceId, asset, CREATED]);
      await tx.execute(`INSERT INTO noticeos.pulses (workspace_id, asset_id, pulse_date, received_at, envelope)
        VALUES ($1, $2, '2026-03-20', $3::timestamptz, $4::json)`, [tx.workspaceId, asset, saved.toISOString(),
        JSON.stringify({ generatedAt: saved.toISOString(), negativeByPage: [{ page: '/checkout', count: 4 }] })]);
    }
  });
  const url = 'https://tower.example.com/api/assets/kept.example.com/brief';
  const ask = async (now: Date, body?: unknown) => {
    const answer = await answerProductBrief(new Request(url, body === undefined ? {} : { method: 'POST', body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', origin: 'https://tower.example.com' } }), env.STORE, 'kept.example.com', null, undefined, now);
    expect(answer.status).toBe(200);
    return await answer.json() as ProductBriefView;
  };
  expect((await ask(saved, { createdAt: CREATED, expect: 0, save: true })).version).toBe(1);
  await env.STORE.write(tx => tx.execute(`INSERT INTO noticeos.annotations (workspace_id, asset_id, at, kind, ref)
    VALUES ($1, 'kept.example.com', '2026-03-20T10:00:00Z', 'deploy', 'v2')`, [tx.workspaceId]));

  const hour = Date.parse('2026-03-20T11:00:00.000Z');
  expect((await recordCustomerHealthHistory(env, hour)).briefVersions).toBe(1);
  expect(await ask(new Date(hour))).toMatchObject({ version: 2, changes: [], saved: { by: 'Hourly check',
    changes: [{ key: 'journeys.feedback', change: 'recheck' }] } });
  expect((await recordCustomerHealthHistory(env, hour + 3_600_000)).briefVersions).toBe(0);
});
