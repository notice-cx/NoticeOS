// The annotation writer: one implementation behind three capabilities.
// `POST /api/annotations` with the operator bearer, the same address with a
// product's own key (./product-deploys.ts narrows what that key may say) and the
// `createAnnotation()` RPC (the Tower's Service Binding) are ways to be allowed
// to write, not ways to write; the rules live here so the lanes cannot drift
// apart.

import { LIFECYCLE_REF_PREFIX } from '@noticeos/contract/configuration';
import { RELEASE_NOTE_PREFIX } from '@noticeos/contract/deploy-references';
import type {
  AnnotationKind,
  AnnotationRow,
  CreateAnnotationInput,
  CreateAnnotationResult,
} from '@noticeos/contract';
import { javascriptInstant, type Transaction } from '@noticeos/postgres';
import { recordMutation, type MutationActor } from '@noticeos/postgres/mutation-audit';
import { assetKnown } from './asset-registry.js';
import {
  ASSET_ID_MAX,
  FUTURE_SKEW_MS,
  Issues,
  enumValue,
  optionalString,
  pastInstant,
  requiredString,
} from './routes/validate.js';

/** The `annotations.kind` CHECK constraint, typed against the contract so the
 * two cannot disagree silently. */
export const ANNOTATION_KINDS: readonly AnnotationKind[] = [
  'deploy',
  'model-change',
  'config',
  'incident',
  'autonomy-change',
  'external',
];

/** commit sha / config version / model+version / update-calendar id. */
export const ANNOTATION_REF_MAX = 256;
export const ANNOTATION_NOTE_MAX = 1000;

/** An annotation in the row's own words; its number is the id a reader shows. */
const COLUMNS = `annotation_number AS id, asset_id AS asset, at, kind, ref, note, created_at`;

/** An annotation as Postgres returns it: the number is an `int8`. */
type StoredAnnotation = Omit<AnnotationRow, 'id'> & { id: bigint } & Record<string, unknown>;

function asRow(row: StoredAnnotation): AnnotationRow {
  return {
    id: Number(row.id),
    asset: row.asset,
    at: javascriptInstant(row.at),
    kind: row.kind,
    ref: row.ref,
    note: row.note,
    created_at: javascriptInstant(row.created_at),
  };
}

/** Every event on this asset whose `ref` is this task id or whose note contains
 * it, oldest first. Containing an id is not naming it: the caller reads each
 * event for the task it names. */
export async function annotationsMentioning(tx: Transaction, asset: string, task: string): Promise<AnnotationRow[]> {
  const rows = await tx.query<StoredAnnotation>(
    `SELECT ${COLUMNS}
       FROM noticeos.annotations
      WHERE asset_id = $1 AND (ref = $2 OR strpos(note, $2) > 0)
      ORDER BY at ASC, annotation_number ASC`,
    [asset, task],
  );
  return rows.map(asRow);
}

/**
 * Validate one claimed timeline event and write it if it is not already there.
 *
 * `input` is caller-supplied on both lanes — an HTTP body and an RPC argument
 * are equally untrusted — so every field is validated here regardless of the
 * static type. A rejected field or an unknown asset comes back as a result;
 * only a store failure throws.
 *
 * `onceWhileNewest` is for a release that reports itself as it goes live, so
 * without `at`: when its `ref` is already the asset's newest event of that kind,
 * it is the same release sent again, however long the retry took. Going back to
 * an older commit is a new event, because another one is newest by then. The
 * other one can also be an imported release whose deployment time nobody knows:
 * it is no deploy, but a later release of another commit all the same.
 */
export async function writeAnnotation(
  env: IngestEnv,
  input: CreateAnnotationInput,
  nowMs: number = Date.now(),
  actor: MutationActor | null = null,
  { onceWhileNewest = false }: { onceWhileNewest?: boolean } = {},
): Promise<CreateAnnotationResult> {
  const issues = new Issues();
  const asset = requiredString(issues, input.asset, 'asset', ASSET_ID_MAX);
  const kind = enumValue(issues, input.kind, 'kind', ANNOTATION_KINDS);
  // `at` defaults to now, so an annotation written the moment a deploy lands
  // needs no clock handling on the caller's side.
  const at =
    input.at === undefined || input.at === null
      ? new Date(nowMs).toISOString()
      : pastInstant(issues, input.at, 'at', nowMs, FUTURE_SKEW_MS);
  const ref = optionalString(issues, input.ref, 'ref', ANNOTATION_REF_MAX);
  const note = optionalString(issues, input.note, 'note', ANNOTATION_NOTE_MAX);
  // Daily revenue reads these as the days a site was archived, so only the
  // status write itself (asset-state.ts) records one.
  if (ref?.startsWith(LIFECYCLE_REF_PREFIX)) {
    issues.add('ref', 'reserved', `A ref that starts with ${LIFECYCLE_REF_PREFIX} is recorded by the status change itself`);
  }

  if (!issues.ok || !asset || !kind || !at) {
    return { ok: false, error: 'validation', issues: issues.list };
  }

  // An unknown asset is a clean error, not a raw FK failure.
  if (!(await assetKnown(env.STORE, asset))) {
    return { ok: false, error: 'unknown_asset', asset };
  }

  // Idempotent re-post: identity is (asset, at, kind, ref); `note` is prose
  // about the event, not part of what makes it the same event. `IS NOT
  // DISTINCT FROM` is null-safe, so two ref-less deploys at the same instant
  // still collapse to one row. The read and the insert are one transaction
  // holding that identity, so two posts of one event at once are one row.
  const byNewest = onceWhileNewest && ref !== null;
  return env.STORE.write(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      `noticeos.annotation:${tx.workspaceId}:${JSON.stringify(byNewest ? [asset, 'newest', kind] : [asset, at, kind, ref])}`,
    ]);
    const [existing] = byNewest ? await tx.query<StoredAnnotation>(
      `SELECT ${COLUMNS}
         FROM (SELECT * FROM noticeos.annotations
                WHERE asset_id = $1 AND kind = $2
                ORDER BY at DESC, annotation_number DESC
                LIMIT 1) newest
        WHERE ref = $3 AND NOT EXISTS (
          SELECT FROM noticeos.annotations later
           WHERE later.asset_id = $1 AND later.at > newest.at AND later.ref <> $3 AND starts_with(later.note, $4))`,
      [asset, kind, ref, RELEASE_NOTE_PREFIX],
    ) : await tx.query<StoredAnnotation>(
      `SELECT ${COLUMNS}
         FROM noticeos.annotations
        WHERE asset_id = $1 AND at = $2::timestamptz AND kind = $3 AND ref IS NOT DISTINCT FROM $4
        ORDER BY annotation_number ASC
        LIMIT 1`,
      [asset, at, kind, ref],
    );
    if (existing) return { ok: true, created: false, annotation: asRow(existing) };

    return { ok: true, created: true, annotation: await insertAnnotation(tx, { asset, at, kind, ref, note }, actor) };
  });
}

/** Write one timeline event inside the caller's transaction, so the event and
 * the change it records are stored together or not at all. */
export async function insertAnnotation(
  tx: Transaction,
  { asset, at, kind, ref, note = null }: {
    asset: string; at: string; kind: AnnotationKind; ref: string | null; note?: string | null;
  },
  actor: MutationActor | null,
): Promise<AnnotationRow> {
  const [inserted] = await tx.query<StoredAnnotation>(
    `INSERT INTO noticeos.annotations (workspace_id, asset_id, at, kind, ref, note)
     VALUES ($1::uuid, $2, $3::timestamptz, $4, $5, $6)
     RETURNING ${COLUMNS}`,
    [tx.workspaceId, asset, at, kind, ref, note],
  );
  if (!inserted) {
    // A write that produced no row is never reported as a write that worked.
    throw new Error('annotation_write_failed: insert returned no row');
  }
  await recordMutation(tx, actor, { event: 'annotation.create', assetId: asset,
    subject: { annotationNumber: String(inserted.id), kind } });
  return asRow(inserted);
}
