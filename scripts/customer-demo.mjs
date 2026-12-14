import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { openIdentityDatabase } from '../packages/postgres/src/identity-engine.mjs';
import { openWorkspaceStore } from '../packages/postgres/src/store.mjs';
import { DEMO_ASSETS } from './demo-scenario.mjs';
import { cloudDocument, visitorLimit } from './demo-visitor.mjs';
import { customerAddress } from './identity-protocol.mjs';

const pages = new Set([
  '/demo', '/demo/products', '/demo/agents', '/demo/tasks', '/demo/results', '/demo/activity',
  '/demo/products/trail-notes', '/demo/products/pinwell', '/demo/products/light-brief',
  '/demo/products/weeknight-pantry', '/demo/products/fresh-rows',
]);
const catalog = DEMO_ASSETS.filter(item => !item.isOs).map(({ id, name, prefix }) => ({ id, name, prefix }));
const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
const deny = status => new Response(null, { status, headers });
const unavailable = () => new Error('The public demo requires a separate, active synthetic workspace.');

// Resolve only the configured IDs. Do not fall back to a single workspace,
// an identity alias, a request header or a browser's current selection.
async function verifyAddresses(operating, trustedOrigin, localTowerOrigin) {
  const { demoWorkspaceId, workspaces, identityAddress, identitySecret } = operating;
  const { pool } = await openIdentityDatabase({ connectionString: identityAddress, sessionSecret: identitySecret,
    trustedOrigin, localTowerOrigin });
  try {
    const { rows } = await pool.query(`
      SELECT noticeos_identity.workspace_address(id) AS slug
      FROM unnest($1::uuid[]) AS selected(id)`, [workspaces.map(row => row.workspaceId)]);
    if ((rows.length === 0) !== (operating.previewOnly === true)
        || rows.some(row => !customerAddress(row.slug))) throw unavailable();
    const { rowCount } = await pool.query(`
      SELECT 1 WHERE noticeos_identity.workspace_address($1) = 'demo'
        AND NOT EXISTS (SELECT FROM noticeos_identity.auth_member WHERE organization_id=$1)
        AND NOT EXISTS (SELECT FROM noticeos_identity.auth_invitation WHERE organization_id=$1 AND status='pending')`,
    [demoWorkspaceId]);
    if (rowCount !== 1) throw unavailable();
  } finally { await pool.end(); }
}

export async function openCustomerDemo(operating, trustedOrigin, localTowerOrigin) {
  const { demoWorkspaceId: workspaceId } = operating;
  await verifyAddresses(operating, trustedOrigin, localTowerOrigin);
  const store = openWorkspaceStore(operating.address, { workspaceId, maxConnections: 1 });
  const limit = visitorLimit({ previewOnly: operating.previewOnly });
  // Check lifecycle and the complete public catalog on each read. Never
  // serialize database rows, customer labels or a rehearsal's private state.
  async function read() {
    const rows = await store.read(tx => tx.query(`
      SELECT a.asset_id, a.display_name, a.status
      FROM noticeos.assets a JOIN noticeos.workspaces w USING (workspace_id)
      WHERE w.workspace_id=$1 AND w.slug='demo' AND w.status='active'
        AND (NOT $3::boolean OR noticeos.only_workspace()=w.workspace_id)
      ORDER BY a.list_position, a.asset_id LIMIT $2`, [workspaceId, catalog.length + 1, operating.previewOnly === true]));
    if (rows.length !== catalog.length || rows.some((row, index) => row.status !== 'live'
        || row.asset_id !== catalog[index].id || row.display_name !== catalog[index].name)) throw unavailable();
  }
  try { await read(); }
  catch (error) { await store.close(); throw error; }

  let reading;
  async function ready() {
    try {
      reading ??= read().finally(() => { reading = undefined; });
      await reading;
      return true;
    } catch { return false; }
  }
  async function serve(method, url, dispatch) {
    const { pathname } = url;
    if (pathname !== '/demo' && !pathname.startsWith('/demo/')) {
      const reply = await dispatch();
      return pathname.startsWith('/api/') ? reply : cloudDocument(method, reply);
    }
    if (method !== 'GET' || url.search) return deny(403);
    if (pathname === '/demo/') return new Response(null, { status: 302, headers: { ...headers, location: '/demo' } });
    if (!pages.has(pathname) && pathname !== '/demo/data/public') return deny(403);
    const busy = limit(method, url);
    if (busy) return busy;
    if (pages.has(pathname)) return cloudDocument(method, await dispatch({ anonymous: true }));
    // Share one bounded check across simultaneous requests. Each caller gets
    // a separate body and no result survives the end of its check.
    return await ready() ? Response.json({ visitor: true, assets: catalog }, { headers }) : deny(503);
  }
  return { serve, ready, close: () => store.close() };
}

// Capture only the verified client resources used by the welcome and demo
// screens. No request can select a file on disk or start a backend Worker.
const types = new Map([
  ['.js', 'text/javascript'], ['.css', 'text/css'], ['.woff2', 'font/woff2'], ['.svg', 'image/svg+xml'],
  ['.webp', 'image/webp'], ['.png', 'image/png'], ['.ico', 'image/x-icon'],
]);
export function previewClient(root, artifact) {
  const files = new Map();
  for (const name of artifact.publicFiles) {
    const page = name === 'client/index.html';
    const type = page ? 'text/html; charset=utf-8' : types.get(extname(name));
    if (!type || (!page && !/^client\/(?:assets|brand|fonts)\//u.test(name))) continue;
    const bytes = readFileSync(join(root, name));
    if (createHash('sha256').update(bytes).digest('hex') !== artifact.files[name]) throw unavailable();
    const body = page ? bytes.toString('utf8').replace('<head>', '<head><meta name="notice-preview" content="demo">') : bytes;
    files.set(page ? '/' : name.slice('client'.length), { type, body });
  }
  return {
    serves: path => files.has(path),
    dispatchFetch(url) {
      const file = files.get(new URL(url).pathname);
      return file ? new Response(file.body, { headers: { ...headers, 'content-type': file.type } }) : deny(404);
    },
  };
}
