// POST /api/erased-files — the runner's door onto what an erase still owes.
// An empty object runs every pass that is due and names the data panel folders
// left to delete; `folders` reports what became of them (erased-files.ts).

import { readBoundedJsonText } from '../../../../scripts/bounded-json-body.mjs';
import { workspaceProfile } from '../../../../scripts/product-env.mjs';
import { authenticateOperator } from '../auth.js';
import { answerErasedFiles, erasedFoldersOf } from '../erased-files.js';
import { json } from '../responses.js';

export async function handleErasedFiles(request: Request, env: IngestEnv): Promise<Response> {
  if (workspaceProfile(env) !== 'standalone' || request.headers.has('origin')) return json({ error: 'forbidden' }, 403);
  if (!(await authenticateOperator(request, env.OPERATOR_TOKEN))) return json({ error: 'unauthorized' }, 401);
  let body: unknown;
  try { body = JSON.parse(await readBoundedJsonText(request, 256 * 1024)); } catch { return json({ error: 'invalid_request' }, 400); }
  const done = erasedFoldersOf(body);
  if (!done) return json({ error: 'invalid_request' }, 400);
  return json(await answerErasedFiles(env, done), 200, { 'cache-control': 'no-store' });
}
