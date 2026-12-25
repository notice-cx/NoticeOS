// @vitest-environment node
import { expect, it } from 'vitest';
import { createTestStore } from './postgres-store';
import { loadBanking } from '../worker/banking';
import { handleStoredRead } from '../worker/stored-read-route';
import type { TowerConfig } from '../worker/config-source';

it('reads the current connection edit without modifying ledger totals', async () => {
  const ctx = await createTestStore();
  expect((await loadBanking(ctx.call)).state).toBe('not-connected');
  await ctx.call.write(tx => tx.query(`INSERT INTO noticeos.integration_connections
    (workspace_id, provider, scope, created_at, updated_at) VALUES ($1, 'mercury', 'shared', '2026-11-01', '2026-11-01')`, [tx.workspaceId]));
  expect((await loadBanking(ctx.call)).state).toBe('awaiting');
  const payload = { currency: 'USD', windowStart: '2026-10-01T12:00:00Z', windowEnd: '2026-11-05T12:00:00Z', accounts: [], transactions: [] };
  await ctx.call.write(tx => tx.query(`INSERT INTO noticeos.mercury_readings
    (workspace_id, connection_id, connection_updated_at, observed_at, payload)
    SELECT workspace_id, connection_id, updated_at, '2026-11-05T12:00:00Z', $1::jsonb
    FROM noticeos.integration_connections WHERE provider = 'mercury'`, [JSON.stringify(payload)]));
  expect(await loadBanking(ctx.call)).toMatchObject({ state: 'recorded', observedAt: '2026-11-05T12:00:00.000Z', snapshot: payload });
  const config = async () => ({ osTimeZone: 'UTC', domainOrders: [], recurringCosts: [] }) as unknown as TowerConfig;
  const money = async (query: string, balances?: boolean) => {
    const response = await handleStoredRead(new Request('https://tower.example/api/financials' + query),
      { store: ctx.call, config, compiledTimeZone: 'UTC', balances });
    return { status: response!.status, body: await response!.json() };
  };
  for (const [query, status] of [['', 200], ['?period=2020-01', 404], ['?period=nonsense', 400]] as const) {
    expect(await money(query, true)).toMatchObject({ status, body: { banking: { state: 'recorded', snapshot: payload } } });
    // A caller that does not say its reader may see balances sends none.
    for (const balances of [false, undefined]) {
      expect(await money(query, balances)).toMatchObject({ status, body: { banking: { state: 'withheld', observedAt: null, snapshot: null } } });
    }
  }
  expect((await money('', true)).body).toMatchObject({ empty: true, months: [] });
  await ctx.call.write(tx => tx.query(`UPDATE noticeos.integration_connections SET updated_at = '2026-11-06' WHERE provider = 'mercury'`));
  expect((await loadBanking(ctx.call)).state).toBe('awaiting');
  await ctx.call.write(tx => tx.query(`DELETE FROM noticeos.integration_connections WHERE provider = 'mercury'`));
  expect((await loadBanking(ctx.call)).state).toBe('not-connected');
});
