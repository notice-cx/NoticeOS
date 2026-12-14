import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { openWorkspaceStore } from '../../packages/postgres/src/store.mjs';
import { releasedDefaultDocuments } from '../released-defaults.mjs';
import { openWorkspace, scenarioForDemo } from './workspace.mjs';
import { Conflict, rehearsal } from './session.mjs';

const base = '/demo/data/p/';
const json = (data, status = 200, more = {}) => Response.json(data, {
  status, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...more },
});
const refuse = () => json({ error: 'This demo is read-only.' }, 403);

export function provisionDemo(cluster, scenario) {
  const id = scenario.manifest.workspaceId;
  cluster.run(`BEGIN;
    SELECT noticeos_platform.prepare_workspace(:'workspace'::uuid, 'demo', 'Notice demo',
      'presenter@example.test', now() + interval '1 day', :'defaults'::jsonb);
    UPDATE noticeos.workspaces SET status='active' WHERE workspace_id=:'workspace'::uuid;
    INSERT INTO noticeos.assets(workspace_id,asset_id,display_name,status,list_position)
      SELECT :'workspace'::uuid, item->>'id', item->>'name', 'live', position
      FROM jsonb_array_elements(:'assets'::jsonb) WITH ORDINALITY AS a(item,position);
    COMMIT;`, { vars: { workspace: id, defaults: JSON.stringify(releasedDefaultDocuments()),
    assets: JSON.stringify(scenario.assets.filter(a => !a.isOs)) } });
}

// Server-selected scope only. Public reads have no access to the presenter's
// state, files, task board or commands, even in the same browser.
export async function openRehearsal({ db, root, tools, agent, origin }) {
  const scenario = scenarioForDemo();
  provisionDemo(db.cluster, scenario);
  const workspaceId = scenario.manifest.workspaceId;
  const store = openWorkspaceStore(db.address, { workspaceId });
  const products = await store.read(tx => tx.query(
    'SELECT asset_id AS id, display_name AS name FROM noticeos.assets WHERE workspace_id=$1 ORDER BY list_position', [workspaceId]));
  const assets = products.map(p => ({ ...p, prefix: scenario.assets.find(a => a.id === p.id).prefix }));
  const key = randomBytes(32).toString('hex');
  const cookie = 'notice_rehearsal_' + new URL(origin).port + '=' + randomBytes(32).toString('hex');
  let pending = Promise.resolve(), replacing, active, closing;
  const retired = new Set();
  async function dispose(run) {
    try { await run.close(); retired.delete(run); }
    catch { retired.add(run); console.warn('Could not clean up a retired rehearsal.'); }
  }
  async function replace() {
    const old = active;
    active = await fresh();
    await dispose(old);
  }
  function save(state) {
    const data = JSON.stringify(state);
    pending = pending.catch(() => {}).then(() => store.write(tx => tx.execute(
      `INSERT INTO noticeos.config_documents(workspace_id,document_key,body,version,updated_at)
       VALUES ($1,'demo-rehearsal',$2::json,1,now())
       ON CONFLICT(workspace_id,document_key) DO UPDATE SET body=excluded.body,
       version=noticeos.config_documents.version+1,updated_at=now()`, [workspaceId, data])));
    void pending.catch(() => console.warn('Could not save the rehearsal.'));
  }
  async function fresh() {
    const dir = mkdtempSync(join(root, 'run-'));
    let space;
    try {
      space = await openWorkspace(dir, tools, scenario);
      const current = rehearsal(dir, { ...space, assets }, agent, save);
      const previous = pending;
      save(current.state);
      try { await pending; }
      catch (error) { pending = previous; throw error; }
      return { ...current, async close() { await current.close(); rmSync(dir, { recursive: true, force: true }); } };
    } catch (error) {
      await space?.close();
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }
  try { active = await fresh(); } catch (error) { await store.close(); throw error; }
  const publicView = { ...active.state, revision: 'visitor', model: null, visitor: true };
  const read = async () => {
    const observed = pending;
    try { await observed; }
    catch {
      // A failed save may be the last operation (e.g. Hold). Retry the
      // newest state on read, without replaying its page or task effects.
      if (observed === pending && !replacing && !closing) save(active.state);
      await pending;
    }
    const [row] = await store.read(tx => tx.query(
      "SELECT body::text AS state FROM noticeos.config_documents WHERE workspace_id=$1 AND document_key='demo-rehearsal'", [workspaceId]));
    const saved = JSON.parse(row.state);
    if (saved.revision !== active.state.revision) {
      if (observed !== pending && !replacing && !closing) return read();
      throw new Conflict();
    }
    return json(saved);
  };
  // Only the explicit rehearsal server opts the hosted UI into the visitor
  // and presenter routes. Standalone and other hosted builds keep their entry.
  async function serve(req, dispatch) {
    const { pathname } = new URL(req.url);
    if (pathname.startsWith('/demo/data/')) return handle(req);
    if (pathname === '/demo/') return Response.redirect(origin + '/demo', 302);
    const reply = await dispatch();
    if (pathname !== '/' && !/^\/demo(?:\/present)?(?:\/products(?:\/(?:trail-notes|pinwell))?|\/activity)?$/u.test(pathname)) return reply;
    if (req.method !== 'GET' ||
        !reply.ok || !reply.headers.get('content-type')?.startsWith('text/html')) return reply;
    const headers = new Headers(reply.headers);
    for (const name of ['content-length','content-encoding','etag','last-modified']) headers.delete(name);
    headers.set('cache-control', 'no-store');
    const html = (await reply.text()).replace('<head>', '<head><meta name="notice-cloud" content="demo">')
      .replaceAll('NoticeOS', 'Notice').replace(/<span class="notice-wordmark-os">OS<\/span>/gu, '');
    return new Response(html, { headers });
  }
  async function handle(req) {
    const url = new URL(req.url);
    const { pathname } = url;
    if (url.origin !== origin || url.search) return refuse();
    if (pathname === '/demo/data/public' && req.method === 'GET') return json(publicView);
    if (!pathname.startsWith(base)) return refuse();
    const action = pathname.slice(base.length);
    if (req.method === 'POST' && req.headers.get('origin') !== origin) return refuse();
    if (action === 'session' && req.method === 'POST' && req.headers.get('x-notice-demo') === key) {
      return json({ ok: true }, 200, { 'set-cookie': cookie + '; HttpOnly; SameSite=Strict; Path=' + base + (origin.startsWith('https:') ? '; Secure' : '') });
    }
    if (!req.headers.get('cookie')?.split(/; */u).includes(cookie)) return refuse();
    if (replacing || closing) return json({ error: 'Reset in progress.' }, 409);
    try {
      if (req.method === 'GET') {
        if (action === 'state') return await read();
        if (action.startsWith('example/')) {
          const page = active.page(pathname);
          if (page) return new Response(page.html, { status: page.status, headers: {
            'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
            'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'",
          } });
        }
        if (action.startsWith('task/')) {
          const id = action.slice(5);
          if (id && [active.state.trailTask, active.state.pinwellTask].includes(id)) {
            const reply = await active.read(id);
            if (!reply.ok) return json({ error: 'Task unavailable.' }, 503);
            const { task, comments } = await reply.json();
            return json({ id: task.id, title: task.title, status: task.status, description: task.description,
              acceptance: task.acceptance, comments: comments.map(c => c.text) });
          }
        }
        return refuse();
      }
      if (req.method !== 'POST' || req.headers.get('content-type') !== 'application/json' || action !== 'act') return refuse();
      const { revision, command } = await req.json().catch(() => null) ?? {};
      if (typeof command !== 'string' || replacing || closing || active.state.revision !== revision) throw new Conflict();
      if (command === 'reset') {
        if (active.state.working) throw new Conflict();
        replacing = replace();
        try { await replacing; }
        finally { replacing = null; }
      } else active.act(command, revision);
      return await read();
    } catch (error) {
      if (error instanceof Conflict) return json({ error: 'Decision changed. Check the latest version.' }, 409);
      return json({ error: 'Demo unavailable. Try again.' }, 503);
    }
  }
  return {
    workspaceId, key, serve,
    close() {
      return closing ??= (async () => {
        await replacing?.catch(() => {});
        await dispose(active);
        for (const run of [...retired]) await dispose(run);
        await pending.catch(() => {});
        await store.close();
      })();
    },
  };
}
