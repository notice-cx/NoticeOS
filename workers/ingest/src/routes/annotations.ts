// POST /api/annotations — the timeline-event writer. Two keys open it. The
// operator's records any event, backdating included: a batch that shipped three
// weeks ago is annotated at its ship time. A product's own key records that
// product's deploys and nothing else (../product-deploys.ts), so a release can
// report itself. A customer workspace takes the same deploys with the site's
// report token (./site-report.ts). The Tower reaches the same writer
// (../annotations.ts) through the `createAnnotation()` RPC. A deploy that names a
// task also opens the task's outcome check (../deploy-checks.ts), and `check`
// says what came of that.

import type { CreateAnnotationInput, CreateAnnotationResult } from '@noticeos/contract';
import { readBoundedJsonText } from '../../../../scripts/bounded-json-body.mjs';
import { authenticateAsset, authenticateOperator, bearer } from '../auth.js';
import { recordAnnotation } from '../deploy-checks.js';
import { recordProductDeploy } from '../product-deploys.js';
import { json } from '../responses.js';
import { asRecord } from '../shared.js';
import { readJsonObject } from './validate.js';

/** Far above the longest deploy a product can record. */
export const PRODUCT_BODY_MAX_BYTES = 16 * 1024;

export async function handleAnnotations(
  request: Request,
  env: IngestEnv,
  nowMs: number = Date.now(),
): Promise<Response> {
  if (!(await authenticateOperator(request, env.OPERATOR_TOKEN))) return handleProductDeploy(request, env, nowMs);

  const body = await readJsonObject(request);
  if (body instanceof Response) return body;

  // A claim, not a check: `writeAnnotation` validates every field of it.
  const result = await recordAnnotation(env, body as unknown as CreateAnnotationInput, nowMs);
  return result.ok
    ? json({ ...outcome(result), annotation: result.annotation }, result.created ? 201 : 200)
    : refusal(result);
}

/**
 * The product a key belongs to is the only one it can name: any other `asset`
 * gets the same 401 as a wrong key. The answer leaves the stored event out,
 * because the key reads nothing and the event may be the operator's.
 */
async function handleProductDeploy(request: Request, env: IngestEnv, nowMs: number): Promise<Response> {
  if (bearer(request) === null) return json({ error: 'unauthorized' }, 401);
  let body: Record<string, unknown> | null;
  try {
    body = asRecord(JSON.parse(await readBoundedJsonText(request, PRODUCT_BODY_MAX_BYTES)));
  } catch {
    body = null;
  }
  const asset = body?.asset;
  if (!body || typeof asset !== 'string') {
    return json({ error: 'unauthorized', detail: "A product's key needs a JSON body that names its asset" }, 401);
  }
  if (!(await authenticateAsset(request, env.ASSET_TOKENS, asset))) return json({ error: 'unauthorized' }, 401);
  if (body.kind !== 'deploy') {
    return json({ error: 'forbidden', detail: "A product's key records deploys only" }, 403);
  }
  return productDeployAnswer(await recordProductDeploy(env, asset, body, nowMs));
}

/** What a product hears about its own deploy, whichever way it came in. */
export function productDeployAnswer(result: CreateAnnotationResult): Response {
  return result.ok ? json(outcome(result), result.created ? 201 : 200) : refusal(result);
}

type Refused = Extract<CreateAnnotationResult, { ok: false }>;
type Recorded = Extract<CreateAnnotationResult, { ok: true }>;

function outcome({ created, check }: Recorded) {
  return { created, duplicate: !created, ...(check === undefined ? {} : { check }) };
}

function refusal(result: Refused): Response {
  return result.error === 'unknown_asset'
    ? json({ error: 'unknown_asset', detail: result.asset }, 422)
    : json({ error: 'validation', issues: result.issues }, 422);
}
