import { isIP } from 'node:net';
import { isPrivateTowerOrigin } from './browser-request-policy.mjs';
import { isTunnelOrigin } from './customer-tunnel.mjs';
import { previewDatabases } from './local-customer-operating.mjs';
import { startCustomerRuntime } from './local-customer.mjs';

/** Start only the public client and demo reader. The caller owns the
 * container port mapping, database preparation and shutdown. */
export async function startCloudPreview({ artifactRoot, origin, bridgePeer, workerState, connectionString,
  identityDatabase, identitySecret, demoWorkspaceId, listenPort = 5173 }) {
  const loopback = bridgePeer === '127.0.0.1';
  if (!isTunnelOrigin(origin) || isIP(bridgePeer) !== 4
    || (!loopback && !isPrivateTowerOrigin(`http://${bridgePeer}:5173`))
    || !Number.isInteger(listenPort) || listenPort < 1024 || listenPort > 65535) {
    throw new Error('Preview requires an HTTPS origin and private gateway.');
  }
  const plan = { url: origin, tunnelOrigin: origin, port: listenPort };
  const addresses = previewDatabases(connectionString, identityDatabase, plan, !loopback);
  return startCustomerRuntime(plan, { ...addresses, identitySecret, workerState, workspaces: [], previewOnly: true,
    operating: { demoWorkspaceId }, deployment: { artifactRoot, bridgePeer, listenPort } });
}
