import assert from 'node:assert/strict';
import { STANDALONE_ROUTES } from '../../apps/tower/test/customer-mode-routes.ts';
import { sealedProviderSql } from './customer-backup.mjs';

const ASSET = 'balance.example';
const CURRENT = 987654321, AVAILABLE = 987654322, PAYMENT = -876543219, CREDIT = '7654.32', COST = 4321, COST_SHOWN = '43.21';
const WALLET = `0x${'a1'.repeat(20)}`, TOKEN = `0x${'c3'.repeat(20)}`, TRANSFER = `0x${'b2'.repeat(32)}`;
/** What only a reader with `balances.read` may be sent, however it is written. */
const PLANTED = /9,?876,?543\.?2[12]|8,?765,?432\.?19|7,?654\.32|Planted (?:reserve|payee)|(?:a1){20}|(?:b2){32}/iu;
const HOLDS_BALANCES = ['/api/financials', '/api/financials?period=2020-01', '/api/financials?period=nonsense', '/api/integrations/providers'];

/** Plants a bank reading, a prepaid credit, a payment wallet and a cost in one workspace, then
 * asks every route and agent tool a viewer may use, as its owner and as a viewer.
 * `agent` is the token of an agent the viewer connected. */
export async function verifyBalancesByRole({ origin, db, workspace, credentialsKey, owner, viewer, agent }) {
  const month = new Date().toISOString().slice(0, 7);
  const account = '10000000-0000-4000-8000-000000000001';
  const reading = { currency: 'USD', windowStart: '2026-10-01T12:00:00Z', windowEnd: '2026-11-05T12:00:00Z',
    accounts: [{ id: account, name: 'Planted reserve', kind: 'checking', status: 'active', currentMinor: CURRENT, availableMinor: AVAILABLE }],
    transactions: [{ id: '10000000-0000-4000-8000-000000000010', accountId: account, amountMinor: PAYMENT, counterparty: 'Planted payee',
      kind: 'externalTransfer', status: 'sent', createdAt: '2026-11-04T12:00:00Z', postedAt: '2026-11-04T12:00:00Z' }] };
  db.cluster.run(sealedProviderSql(workspace, credentialsKey, 'mercury', { MERCURY_API_TOKEN: 'synthetic' })
    + sealedProviderSql(workspace, credentialsKey, 'dataforseo', { DATAFORSEO_LOGIN: 'synthetic', DATAFORSEO_PASSWORD: 'synthetic' }));
  db.cluster.run(`INSERT INTO noticeos.mercury_readings(workspace_id,connection_id,connection_updated_at,observed_at,payload)
      SELECT workspace_id,connection_id,updated_at,now(),:'reading'::jsonb FROM noticeos.integration_connections
      WHERE workspace_id=:'workspace'::uuid AND provider='mercury';
    UPDATE noticeos.integration_connections SET balance_usd=:'credit'::numeric,balance_seen_at=now()
      WHERE workspace_id=:'workspace'::uuid AND provider='dataforseo';
    INSERT INTO noticeos.assets(workspace_id,asset_id,display_name,domain,status,list_position)
      VALUES (:'workspace'::uuid,:'asset',:'asset',:'asset','live',900);
    INSERT INTO noticeos.ledger_entries(workspace_id,entry_number,kind,asset_id,period_month,family,amount_minor,currency,source,booking_state)
      SELECT :'workspace'::uuid,coalesce(max(entry_number),0)+1,'cost',:'asset',(:'month'||'-01')::date,'infra',:'cost'::bigint,'USD','fixture','reconciled'
      FROM noticeos.ledger_entries WHERE workspace_id=:'workspace'::uuid;`,
  { vars: { workspace, reading: JSON.stringify(reading), credit: CREDIT, asset: ASSET, month, cost: COST } });

  const wallet = { chainId: 4217, wallet: WALLET, token: TOKEN, startBlock: 1, enabled: true, mappings: [{ realm: 'balance', asset: ASSET }] };
  db.cluster.run(`UPDATE noticeos.config_documents SET body=jsonb_set(body::jsonb,'{tempoMpp}',:'wallet'::jsonb)::json
      WHERE workspace_id=:'workspace'::uuid AND document_key='integrations';
    INSERT INTO noticeos.tempo_mpp_payments(workspace_id,chain_id,transaction_hash,log_index,asset_id,token,wallet,memo,amount_base_units,settled_at,observed_at)
      VALUES (:'workspace'::uuid,4217,'${TRANSFER}',1,:'asset','${TOKEN}','${WALLET}','0x${'d4'.repeat(32)}',5000000,now(),now());
    INSERT INTO noticeos.revenue_observations(workspace_id,asset_id,source,account_ref,revenue_date,item_ref,amount_minor,currency,run_ref,recorded_at)
      VALUES (:'workspace'::uuid,:'asset','tempo-mpp','${WALLET}',current_date,'4217:${TRANSFER}:1',500,'USD','fixture',now());`,
  { vars: { workspace, asset: ASSET, wallet: JSON.stringify(wallet) } });

  const ask = (route, headers, { method = 'GET', body } = {}) => fetch(origin + route, { method, signal: AbortSignal.timeout(30_000),
    headers: { origin, ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const tool = (headers, method, params) => ask('/api/mcp', headers, { method: 'POST', body: { jsonrpc: '2.0', id: 1, method, params } });

  const requests = STANDALONE_ROUTES.filter(row => row.customer.is === 'served' && row.customer.from === 'viewer' && !row.board && !row.route.includes('/api/mcp'))
    .map(row => {
      const [method, address] = row.route.split(' ');
      return [address.replace(/\?.*$/u, '').replace(':asset', ASSET) + (row.query ?? ''), { method, body: row.body }];
    });
  requests.push(...HOLDS_BALANCES.filter(route => route.includes('?')).map(route => [route, {}]));
  assert.ok(requests.length > 20, 'the routes a viewer may read');
  const held = [];
  for (const [route, options] of requests) {
    const [toOwner, toViewer] = await Promise.all([owner, viewer].map(async headers => (await ask(route, headers, options)).text()));
    if (PLANTED.test(toOwner)) held.push(route);
    assert.doesNotMatch(toViewer, PLANTED, route);
  }
  assert.deepEqual(held.sort(), HOLDS_BALANCES, 'the owner still reads each planted balance');

  // The payment wallet has an address of its own, and a viewer is refused there.
  const [toOwner, toViewer] = await Promise.all([owner, viewer].map(headers => ask('/api/integrations/tempo-mpp', headers)));
  const tempo = await toOwner.json();
  assert.deepEqual([toOwner.status, tempo.settings, tempo.payments.map(payment => payment.hash)], [200, wallet, [TRANSFER]]);
  assert.equal(toViewer.status, 403);
  assert.doesNotMatch(await toViewer.text(), PLANTED);

  // The viewer's own browser session, and the agent they connected.
  for (const [headers, place] of [[viewer, {}], [{ authorization: `Bearer ${agent}` }, { workspace }]]) {
    const { tools } = (await (await tool(headers, 'tools/list')).json()).result;
    assert.ok(tools.some(entry => entry.name === 'property_report'));
    const samples = { asset: ASSET, sql: 'SELECT 1', document: 'manifest', endpoint: 'appendix/user_data', params: {} };
    for (const { name, inputSchema } of tools) {
      const args = Object.fromEntries((inputSchema.required ?? []).filter(key => key in samples).map(key => [key, samples[key]]));
      const answer = await (await tool(headers, 'tools/call', { name, arguments: { ...args, ...place } })).text();
      assert.doesNotMatch(answer, PLANTED, name);
      if (name === 'property_report') assert.ok(answer.includes(COST_SHOWN), 'an agent of a viewer reads the costs');
    }
  }

  const answers = async route => Promise.all([owner, viewer].map(async headers => (await ask(route, headers)).json()));
  const [ownMoney, seenMoney] = await answers('/api/financials');
  assert.equal(ownMoney.banking.state, 'recorded');
  assert.deepEqual(seenMoney.banking, { state: 'withheld', observedAt: null, snapshot: null });
  assert.ok(JSON.stringify(seenMoney.properties).includes(COST_SHOWN), 'a viewer still reads what the workspace costs');
  for (const answer of [ownMoney, seenMoney]) { delete answer.banking; delete answer.generatedAt; }
  assert.deepEqual(seenMoney, ownMoney, 'nothing but the bank data differs');

  const [ownCards, seenCards] = await answers('/api/integrations/providers');
  const metadata = cards => cards.providers.find(card => card.provider.id === 'dataforseo').credential.metadata;
  assert.equal(metadata(ownCards).balance.usd, CREDIT);
  assert.equal('balance' in metadata(seenCards), false);
  delete metadata(ownCards).balance;
  for (const answer of [ownCards, seenCards]) delete answer.generatedAt;
  assert.deepEqual(seenCards, ownCards, 'nothing but the credit differs');
}
