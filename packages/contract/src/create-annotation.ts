/** Cross-Worker contract for the annotation write. The ingest Worker owns the
 * `annotations` table; the Tower reaches the write through the private ingest
 * Service Binding, and plain data crosses, never a credential. Every field is
 * re-validated inside ingest.
 */
import type { AnnotationKind } from './schema.js';
import type { ValidationIssue } from './validation-issue.js';

export interface CreateAnnotationInput {
  asset: string;
  kind: AnnotationKind;
  /**
   * ISO-8601. Absent means "now" by ingest's clock. Backdating is expected —
   * an event is annotated at the time it happened — and a future instant is
   * rejected.
   */
  at?: string | null;
  /** commit sha / config version / model+version / update-calendar id. */
  ref?: string | null;
  note?: string | null;
}

/** One `annotations` row as the store holds it (snake_case, like `FlagRow`). */
export interface AnnotationRow {
  id: number;
  asset: string;
  at: string;
  kind: AnnotationKind;
  ref: string | null;
  note: string | null;
  created_at: string;
}

/**
 * What a recorded deploy did about the outcome check of the task it names:
 *
 * - `opened`: this deploy opened the check.
 * - `exists`: the task already has a check on this asset.
 * - `no_task`, `several_tasks`: the deploy names no task, or more than one.
 * - `no_finding`: the asset's own task list holds no finding about one page or
 *   one search behind that task. A task of another asset and an id that does not
 *   exist get this same answer, so it tells nothing about either.
 * - `too_old`: the task's first deploy is past the age a check opens for.
 * - `failed`: the check could not be registered; the deploy is recorded.
 * - `other_tasks`: a product sent a deploy that is there already, and the stored
 *   one names other tasks, or none. It stays as it is.
 */
export type DeployCheckAnswer =
  | 'opened' | 'exists' | 'no_task' | 'several_tasks' | 'no_finding' | 'too_old' | 'failed' | 'other_tasks';

/**
 * The outcome of one write attempt. A rejected field and an unknown asset are
 * results, not thrown errors; only an infrastructure failure throws.
 * `created: false` is the idempotent case: identity is `(asset, at, kind,
 * ref)`, so a re-post returns the row already there. `check` is there for a
 * deploy whose caller may register measurements.
 */
export type CreateAnnotationResult =
  | { ok: true; created: boolean; annotation: AnnotationRow; check?: DeployCheckAnswer }
  | { ok: false; error: 'validation'; issues: ValidationIssue[] }
  | { ok: false; error: 'unknown_asset'; asset: string };
