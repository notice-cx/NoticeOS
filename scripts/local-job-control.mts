// Private IPC into the live scheduler; callers never construct or execute a job.
import { createServer, request } from 'node:http';
import { createConnection } from 'node:net';
import { chmod, lstat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { isBingAiExportBatchId, type BingAiExportRebuilds } from '../packages/contract/src/bing-ai-export-files.mjs';
import { panelRebuildAsk, type PanelRebuildAsk, type PanelRebuilds } from './panel-rebuilds.mjs';
import { LOCAL_JOB_SOCKET, manualScheduledJob, parseLocalJobRequest, type LocalJobReply } from './scheduled-jobs.mjs';
import type { ScheduledJobRunner } from './scheduled-job-runner.mjs';
import { redactLogText } from './os-log.mjs';

/** Background callers get a receipt once the run enters history. The scheduler
 * holds ownership until completion regardless of which reply the caller needs. */
export async function invokeLocalJob(id: unknown, {
  scheduler, ready, stopped,
}: { scheduler: ScheduledJobRunner; ready: () => boolean; stopped: () => boolean }, background = false): Promise<LocalJobReply> {
  const job = manualScheduledJob(id);
  if (!job) return { status: 422, body: { error: 'local_job_not_allowed' } };
  // Initialization may start recovery and first-snapshot work. Only the
  // regular scheduler refresh may do that, never a named manual request.
  if (stopped() || !ready() || !scheduler.current(job.id)) return { status: 503, body: { error: 'runner_unavailable' } };
  // A just-saved pause must take effect before a manual invocation.
  await scheduler.refresh();
  if (stopped() || !ready()) return { status: 503, body: { error: 'runner_unavailable' } };
  if (background) {
    return new Promise(resolve => {
      void scheduler.runOnce(job.id, {
        manual: true,
        onStart: runId => resolve({ status: 202, body: { job: job.id, outcome: 'running', runId } }),
      }).then(invocation => resolve(invocationReply(job.id, invocation)),
        () => resolve({ status: 500, body: { error: 'local_job_failed' } }));
    });
  }
  return invocationReply(job.id, await scheduler.runOnce(job.id, { manual: true }));
}

function invocationReply(id: string, invocation: Awaited<ReturnType<ScheduledJobRunner['runOnce']>>): LocalJobReply {
  if (invocation.status !== 'ran') {
    const status = invocation.status === 'busy' || invocation.status === 'paused' ? 409 : 503;
    return { status, body: { error: `job_${invocation.status}` } };
  }
  const result = invocation.result as { outcome?: string; detail?: unknown } | null;
  const outcome = result?.outcome ?? 'failed';
  const detail = typeof result?.detail === 'string' ? redactLogText(result.detail).replace(/\s+/gu, ' ').trim().slice(0, 500) : null;
  return { status: outcome === 'failed' ? 500 : 200, body: { job: id, outcome, ...(detail ? { detail } : {}) } };
}

function parsed(body: string): unknown {
  try { return JSON.parse(body); } catch { return null; }
}

/** Remove only a dead Unix socket, never another live runner's admission. */
async function clearStaleSocket(socketPath: string): Promise<void> {
  let stat;
  try { stat = await lstat(socketPath); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  if (!stat.isSocket()) throw new Error('Runner control path is not a socket.');
  const code = await new Promise<string | null>((resolve) => {
    const socket = createConnection(socketPath);
    socket.once('connect', () => { socket.destroy(); resolve(null); });
    socket.once('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? 'unknown'));
    socket.setTimeout(1_000, () => { socket.destroy(); resolve('timeout'); });
  });
  if (code !== 'ECONNREFUSED') throw new Error('Runner control is already owned or unavailable.');
  await unlink(socketPath);
}

const PANEL_REBUILDS = '/panel-rebuilds';

export async function startLocalJobControl({ root, rebuilds, ...deps }: {
  root: string; scheduler: ScheduledJobRunner; ready: () => boolean; stopped: () => boolean; rebuilds?: PanelRebuilds;
}): Promise<{ close(): Promise<void> }> {
  const socketPath = path.join(root, LOCAL_JOB_SOCKET);
  await clearStaleSocket(socketPath);
  let closing = false;
  const server = createServer((req, res) => {
    const reply = (result: LocalJobReply | { status: number; body: BingAiExportRebuilds }) => {
      res.writeHead(result.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(result.body));
    };
    void (async () => {
      if (closing) { reply({ status: 503, body: { error: 'runner_unavailable' } }); return; }
      const { pathname, searchParams } = new URL(req.url ?? '/', 'http://runner.invalid');
      const imported = pathname === PANEL_REBUILDS && rebuilds !== undefined;
      if (imported && req.method === 'GET') {
        reply({ status: 200, body: { rebuilds: rebuilds.read(searchParams.get('batch') ?? '') } }); return;
      }
      if (req.method !== 'POST' || !imported && req.url !== '/') { reply({ status: 405, body: { error: 'method_not_allowed' } }); return; }
      let body = '';
      for await (const chunk of req) {
        body += String(chunk);
        if (Buffer.byteLength(body) > (imported ? 512 : 256)) { reply({ status: 413, body: { error: 'payload_too_large' } }); return; }
      }
      if (imported) {
        const ask = panelRebuildAsk(parsed(body));
        if (!ask) { reply({ status: 422, body: { error: 'panel_rebuild_not_allowed' } }); return; }
        reply({ status: 202, body: { rebuilds: rebuilds.ask(ask) } }); return;
      }
      const input = parseLocalJobRequest(body);
      if (!input) {
        reply({ status: 422, body: { error: 'local_job_not_allowed' } }); return;
      }
      reply(await invokeLocalJob(input.id, deps, input.background));
    })().catch(() => reply({ status: 500, body: { error: 'local_job_failed' } }));
  });
  server.requestTimeout = 5_000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => { server.removeListener('error', reject); resolve(); });
  });
  try { await chmod(socketPath, 0o600); }
  catch (error) { server.close(); throw error; }
  return { async close() {
    closing = true;
    rebuilds?.close();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  } };
}

/** One request on the runner's private socket, or null when no runner answers.
 * The socket path comes from the installation, never from a request body. */
function askRunner<T>(root: string, target: string, { body, timeoutMs, maxReply = 4096 }: {
  body?: string; timeoutMs: number; maxReply?: number;
}): Promise<{ status: number; body: T } | null> {
  return new Promise((resolve) => {
    const unavailable = () => resolve(null);
    const req = request({ socketPath: path.join(root, LOCAL_JOB_SOCKET), path: target, method: body === undefined ? 'GET' : 'POST',
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), connection: 'close' } }, (res) => {
      let answer = '';
      res.on('data', (chunk) => {
        answer += String(chunk);
        if (answer.length > maxReply) req.destroy(new Error('Invalid runner reply.'));
      });
      res.on('error', unavailable);
      res.on('end', () => {
        try { resolve({ status: res.statusCode ?? 503, body: JSON.parse(answer) as T }); }
        catch { unavailable(); }
      });
    });
    const deadline = setTimeout(() => req.destroy(new Error('Runner request timed out.')), timeoutMs);
    req.once('close', () => clearTimeout(deadline));
    req.once('error', unavailable);
    req.end(body);
  });
}

export async function requestLocalJob(id: string, { root, background = false, timeoutMs = background ? 15_000 : 20 * 60_000 }: {
  root: string; timeoutMs?: number; background?: boolean;
}): Promise<LocalJobReply> {
  if (!manualScheduledJob(id)) return { status: 422, body: { error: 'local_job_not_allowed' } };
  return await askRunner<LocalJobReply['body']>(root, '/', { timeoutMs, body: JSON.stringify({ id, ...(background ? { background: true } : {}) }) })
    ?? { status: 503, body: { error: 'runner_unavailable' } };
}

/** Ask for the panel rebuilds an import needs, or read one batch's. `rebuilds`
 * is null when no runner answers or it holds no record of the batch. */
export async function requestPanelRebuilds(input: PanelRebuildAsk | { read: string }, { root, timeoutMs = 5_000 }: {
  root: string; timeoutMs?: number;
}): Promise<BingAiExportRebuilds> {
  if ('read' in input && !isBingAiExportBatchId(input.read)) return { rebuilds: null };
  // A batch may name every asset the installation has.
  const options = { timeoutMs, maxReply: 1024 * 1024 };
  const answer = 'read' in input
    ? await askRunner<BingAiExportRebuilds>(root, `${PANEL_REBUILDS}?batch=${input.read}`, options)
    : await askRunner<BingAiExportRebuilds>(root, PANEL_REBUILDS, { ...options, body: JSON.stringify(input) });
  return { rebuilds: answer && Array.isArray(answer.body.rebuilds) ? answer.body.rebuilds : null };
}
