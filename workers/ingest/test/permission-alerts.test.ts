import { env } from 'cloudflare:test';
import { openWorkspaceStore } from '@noticeos/postgres';
import { beforeEach, expect, it } from 'vitest';
import { checkCollectionPermission } from '../src/permission-alerts.js';
import { asOwner, reset } from './helpers.js';

const NOW = Date.parse('2027-11-22T08:00:00.000Z'), DAY = 86_400_000;
const SERVICE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const WORKSPACES = [['99999999-9999-4999-8999-999999999991', 'Alder Studio'], ['99999999-9999-4999-8999-999999999992', 'Birch Labs']] as const;

beforeEach(reset);

it('warns from 30 days before a workspace\'s collection permission ends until it is renewed, in that workspace only', async () => {
  for (const [id, name] of WORKSPACES) {
    await asOwner(`INSERT INTO noticeos.workspaces(workspace_id, slug, display_name, status) VALUES ('${id}', 'permission-${id.at(-1)}', '${name}', 'active');
      INSERT INTO noticeos.assets(workspace_id, asset_id, display_name, status, is_os) VALUES ('${id}', 'system', 'System', 'live', true)`);
  }
  const stores = WORKSPACES.map(([workspaceId]) => openWorkspaceStore(env.POSTGRES.connectionString, { workspaceId }));
  const alder = stores[0]!, birch = stores[1]!;
  const ends = (days: number) => new Date(NOW + days * DAY).toISOString();
  const check = (store: typeof alder, days: number, at = NOW) =>
    store.write(tx => checkCollectionPermission(tx, { serviceId: SERVICE, expiresAt: ends(days) }, at));
  const alerts = (store: typeof alder) => store.read(tx => tx.query<{ severity: string; message: string; open: boolean; readings: number }>(
    `SELECT f.severity, f.message, f.resolved_at IS NULL AS open,
       (SELECT count(*)::int FROM noticeos.flag_evidence e WHERE e.flag_id = f.flag_id) AS readings
     FROM noticeos.current_flags f WHERE f.rule_id = 'collection-permission-ending' ORDER BY f.flag_id`));
  try {
    await check(alder, 31);
    await check(birch, 31);
    expect([await alerts(alder), await alerts(birch)]).toEqual([[], []]);

    await check(alder, 29);
    const [raised, ...others] = await alerts(alder);
    expect(others).toEqual([]);
    expect(raised).toMatchObject({ severity: 'warn', open: true });
    expect(raised!.message).toBe('Scheduled collection for Alder Studio stops on 2027-12-21. '
      + 'Renew it on the server: https://github.com/notice-cx/NoticeOS/blob/main/deploy/cloud/server.md#renew-the-yearly-collection-permission');
    expect(await alerts(birch)).toEqual([]);

    // The hourly check repeats nothing; the last week turns it into an error once.
    await check(alder, 29, NOW + 3_600_000);
    expect(await alerts(alder)).toEqual([raised]);
    for (const hours of [0, 1]) await check(alder, 29, NOW + 23 * DAY + hours * 3_600_000);
    const [urgent, ...more] = await alerts(alder);
    expect(more).toEqual([]);
    expect(urgent).toMatchObject({ severity: 'error', message: raised!.message, open: true, readings: raised!.readings + 1 });

    // Renewed: the date moves a year on, and the next check clears the alert.
    await check(alder, 365, NOW + 24 * DAY);
    expect(await alerts(alder)).toMatchObject([{ open: false }]);

    await check(birch, 12);
    const [other] = await alerts(birch);
    expect(other!.message).toContain('Birch Labs');
    expect(JSON.stringify(await alerts(birch))).not.toContain('Alder');
    expect(JSON.stringify(await alerts(alder))).not.toContain('Birch');
  } finally { await Promise.all(stores.map(store => store.close())); }
});
