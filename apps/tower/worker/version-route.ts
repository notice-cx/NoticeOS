import type { RunningVersion, VersionPayload } from '../shared/running-version';

/** What the server that starts this Worker says it runs. Absent for a run
 * without a known version. */
export interface RunningVersionBinding {
  NOTICEOS_RUNNING_VERSION?: RunningVersion;
}

/** Never part of a page or a public answer: the caller admits the reader first. */
export function handleVersionRequest(request: Request, env: RunningVersionBinding): Response {
  if (request.method !== 'GET') return new Response(null, { status: 405, headers: { Allow: 'GET' } });
  const payload: VersionPayload = { version: env.NOTICEOS_RUNNING_VERSION ?? null };
  return Response.json(payload, { headers: { 'cache-control': 'no-store' } });
}
