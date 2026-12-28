import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { openIdentityDatabase } from '../packages/postgres/src/identity-engine.mjs';
import { openWorkspaceStore } from '../packages/postgres/src/store.mjs';
import { HOSTED_DEMO_ASSETS } from './demo-scenario.mjs';
import { cloudDocument, visitorLimit } from './demo-visitor.mjs';
import { customerAddress } from './identity-protocol.mjs';
import { ALL_SCHEDULED_JOBS } from './scheduled-jobs.mjs';

const catalog = HOSTED_DEMO_ASSETS.map(({ id, name, prefix }) => ({ id, name, prefix }));
// Earlier installations keep this exact seed. Use it only to verify the
// existing database, never for routes, icons or the response to a visitor.
const originalSeed = [
  { id: 'lightbrief.example', name: 'Light Brief' },
  { id: 'pinwell.example', name: 'Pinwell' },
  { id: 'weeknightpantry.example', name: 'Weeknight Pantry' },
  { id: 'trailnotes.example', name: 'Trail Notes' },
  { id: 'freshrows.example', name: 'Fresh Rows' },
];
const favicons = new Set(catalog.map(({ id }) => `/demo/favicons/${id}.svg`));
const reports = '/assets/sample-reports.json';
const redirects = new Map([
  ['/demo/', '/demo'], ['/demo/products', '/demo/assets'], ['/demo/results', '/demo/financials'], ['/demo/activity', '/demo/agents'],
  ...catalog.map(({ id, name }) => [`/demo/products/${name.toLowerCase().replaceAll(' ', '-')}`, `/demo/assets/${id}`]),
]);

// These deep links open the same anonymous document. Neither the route nor
// its filters are forwarded to a customer Worker or used to select a file.
const taskFilters = 'q project status priority label assignee sort dir view new';
const workflowFilters = 'activity state q group sort view';
const pages = new Map([
  ['/demo', ''], ['/demo/agents', ''], ['/demo/health', ''], ['/demo/profile', ''], ['/demo/wall', ''], ['/demo/wall/edit', ''],
  ['/demo/assets', 'product status health sort arrange'], ['/demo/assets/new', ''], ['/demo/financials', 'period'],
  ['/demo/alerts', 'asset severity kind'], ['/demo/alerts/history', 'asset severity offset limit'],
  ['/demo/integrations', 'provider connect asset setup fromReport range'],
  ['/demo/tasks', taskFilters], ['/demo/tasks/focus', 'project task'], ['/demo/tasks/live', 'view shipped'],
  ['/demo/tasks/productivity', 'project'], ['/demo/tasks/projects', ''], ['/demo/tasks/members', ''],
  ['/demo/workflows', workflowFilters + ' workflow run'], ['/demo/workflows/schedule', workflowFilters],
  ['/demo/health/operations', workflowFilters], ['/demo/health/operations/schedule', workflowFilters],
]);
for (const tab of ['', '/members', '/ai', '/alert-rules', '/notifications', '/data-collection', '/tv-dashboard',
  '/ownership', '/task-projects', '/installation']) pages.set('/demo/settings' + tab, '');
for (const tab of ['', '/workspace', '/projects', '/members', '/apps', '/you']) pages.set('/demo/tasks/settings' + tab, '');
for (const { id, surface } of ALL_SCHEDULED_JOBS) {
  pages.set(`/demo/${surface === 'system' ? 'health/operations' : 'workflows'}/${id}`, 'run');
}
// A job's run, such as `backup@2026-10-16T04:00:00.000Z/1`: the job, its time
// or `manual`, then up to two ids. No other filter accepts a slash.
const jobRun = /^[a-z\d-]{1,40}@(?:manual|\d{4}-\d\d-\d\dT[\d:.]{8,12}Z)(?:\/[\da-f-]{1,64}){1,2}$/u;
for (const { id } of catalog) {
  pages.set(`/demo/tasks/projects/${id}`, '');
  pages.set(`/demo/tasks/projects/${id}/tasks`, taskFilters);
}

function product(id) {
  return catalog.some(item => item.id === id) || /^os-[0-9a-f]{16}$/u.test(id);
}

function task(id, project) {
  return /^[a-z]{2}-[a-z0-9]{4,12}(?:\.\d{1,4}){0,4}$/u.test(id)
    && catalog.some(item => id.startsWith(item.prefix + '-') && (project === null || project === item.id));
}

function pageAllowed({ pathname, search, searchParams }) {
  if (search.length > 1024) return false;
  let filters = pages.get(pathname);
  const asset = /^\/demo\/assets\/([^/]+)(?:\/(?:growth|journeys|financials|search|codebase|health|alerts|tasks|activity|sources|settings))?$/u.exec(pathname);
  if (asset && product(asset[1])) filters = 'range';
  const project = searchParams.get('project');
  if (pathname.startsWith('/demo/tasks/') && task(pathname.slice('/demo/tasks/'.length), project)) filters = 'project';
  if (filters === undefined) return false;
  if (!search) return true;
  if (!filters || !searchParams.size) return false;
  const keys = new Set(filters.split(' '));
  for (const [key, value] of searchParams) {
    if (!keys.delete(key)) return false;
    if (!/^[\p{L}\p{M}\p{N} ._:@,+&'()-]{1,128}$/u.test(value) && !(key === 'run' && jobRun.test(value))) return false;
    if (key === 'project' && !catalog.some(item => item.id === value)) return false;
    if (key === 'task' && !task(value, project)) return false;
    if (key === 'asset' && !product(value)) return false;
    if (key === 'range' && !['7', '28', '90'].includes(value)) return false;
    if (key === 'period' && !/^\d{4}-(?:0[1-9]|1[0-2])$/u.test(value)) return false;
    if ((key === 'offset' || key === 'limit') && !/^\d{1,6}$/u.test(value)) return false;
  }
  return true;
}

const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
const deny = status => new Response(null, { status, headers });
const unavailable = () => new Error('The public demo requires a separate, active synthetic workspace.');

export async function serveVisitor(method, url, dispatch, limit, ready) {
  const { pathname } = url;
  if (pathname === reports || favicons.has(pathname)) {
    return method === 'GET' && !url.search ? dispatch({ sample: true }) : deny(403);
  }
  if (pathname !== '/demo' && !pathname.startsWith('/demo/')) {
    const reply = await dispatch();
    return pathname.startsWith('/api/') ? reply : cloudDocument(method, reply);
  }
  if (method !== 'GET') return deny(403);
  const location = redirects.get(pathname);
  if (location && !url.search) return new Response(null, { status: 302, headers: { ...headers, location } });
  const snapshot = pathname === '/demo/data/public' && !url.search;
  if (!snapshot && !pageAllowed(url)) return deny(403);
  const busy = limit(method, url);
  if (busy) return busy;
  if (!snapshot) return cloudDocument(method, await dispatch({ anonymous: true }));
  return await ready() ? Response.json({ visitor: true, assets: catalog }, { headers }) : deny(503);
}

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
  // Check lifecycle and the complete seed on each read. Never
  // serialize database rows, customer labels or a rehearsal's private state.
  async function read() {
    const rows = await store.read(tx => tx.query(`
      SELECT a.asset_id, a.display_name, a.status, a.is_os
      FROM noticeos.assets a JOIN noticeos.workspaces w USING (workspace_id)
      WHERE w.workspace_id=$1 AND w.slug='demo' AND w.status='active'
        AND (NOT $3::boolean OR noticeos.only_workspace()=w.workspace_id)
      ORDER BY a.list_position, a.asset_id LIMIT $2`, [workspaceId, originalSeed.length + 1, operating.previewOnly === true]));
    const seed = rows.length === catalog.length ? catalog : originalSeed;
    if (rows.length !== seed.length || rows.some((row, index) => row.status !== 'live' || row.is_os
        || row.asset_id !== seed[index].id || row.display_name !== seed[index].name)) throw unavailable();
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
  const serve = (method, url, dispatch) => serveVisitor(method, url, dispatch, limit, ready);
  return { serve, ready, close: () => store.close() };
}

// The welcome page, the demo's page and the files they load are the same bytes
// for everybody, so the server answers them from memory and a crowd at the demo
// takes no turn in the customer app. Only files verified against the build are
// held. No request can select a file on disk or start a backend Worker.
const types = new Map([
  ['.js', 'text/javascript; charset=utf-8'], ['.css', 'text/css; charset=utf-8'], ['.woff2', 'font/woff2'], ['.svg', 'image/svg+xml'],
  ['.webp', 'image/webp'], ['.png', 'image/png'], ['.ico', 'image/x-icon'],
]);
export function publicClient(root, artifact, { previewOnly = false } = {}) {
  const files = new Map();
  for (const name of artifact.publicFiles) {
    if (!name.startsWith('client/')) continue;
    const path = name.slice('client'.length);
    const sample = path === reports || favicons.has(path);
    const page = name === 'client/index.html';
    if (!sample && !page && !/^client\/(?:assets|brand|fonts|integrations|agents)\//u.test(name)) continue;
    const type = page ? 'text/html; charset=utf-8' : path === reports ? 'application/json' : types.get(extname(name));
    if (!type) continue;
    const bytes = readFileSync(join(root, name)), hash = artifact.files[name];
    if (createHash('sha256').update(bytes).digest('hex') !== hash) throw unavailable();
    const body = page && previewOnly ? bytes.toString('utf8').replace('<head>', '<head><meta name="notice-preview" content="demo">') : bytes;
    // A build names the files in assets/ after their content. The others keep
    // their name from one release to the next, so a browser asks again.
    const caching = page || sample ? {} : { etag: `"${hash}"`,
      'cache-control': path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'public, max-age=0, must-revalidate' };
    files.set(page ? '/' : path, { body, headers: { ...headers, 'content-type': type, ...caching } });
  }
  return {
    serves: path => files.has(path),
    dispatchFetch(url, { ifNoneMatch } = {}) {
      const file = files.get(new URL(url).pathname);
      if (!file) return deny(404);
      const { etag } = file.headers;
      return etag && ifNoneMatch?.split(',').some(tag => tag.trim().replace(/^W\//u, '') === etag)
        ? new Response(null, { status: 304, headers: file.headers }) : new Response(file.body, { headers: file.headers });
    },
  };
}
