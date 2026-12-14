import { readFileSync } from 'node:fs';
import { composeBridgePeer } from '../deploy/compose/customer-entry.mjs';
import { startCloudPreview } from './cloud-preview.mjs';

try {
  const { demoWorkspaceId, connectionString, identityDatabase, identitySecret } =
    JSON.parse(readFileSync('/access/preview.json', 'utf8'));
  const app = await startCloudPreview({
    artifactRoot: '/opt/noticeos/customer-artifacts', workerState: '/tmp/preview',
    origin: process.env.NOTICE_PREVIEW_ORIGIN, bridgePeer: composeBridgePeer(readFileSync('/proc/net/route', 'utf8')),
    demoWorkspaceId, connectionString, identityDatabase, identitySecret,
  });
  const stop = () => { void app.close().catch(() => { process.exitCode = 1; }); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  console.log('Notice demo workspace ready.');
} catch {
  console.error('Preview start refused. Verify the origin, release and sample workspace.');
  process.exitCode = 1;
}
