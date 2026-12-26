// What a recorded deploy names: the task it shipped and the commit it shipped
// from. Ingest reads it to register the task's outcome check and the Tower to
// list the deploys that have none, so both follow one rule. Zod-free: browser
// code imports it. It imports nothing: Node also loads it as it is, for the
// Tower's Vite config, and cannot resolve another file of this folder.

/** What an imported release's note starts with; its JSON follows
 * (release-annotations.ts). */
export const RELEASE_NOTE_PREFIX = 'noticeos-release-v1:';

/** Task ids share the lane's prefix/hash grammar, including gate and child ids. */
export function isTaskId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9]+-{1,2}[a-z0-9]+(\.[0-9]+)*$/i.test(value);
}

export interface DeployReferences {
  /** Null when the deploy names no task, or its note names several. */
  task: string | null;
  /** Every task the deploy names. One naming several opens no check, and is
   * still when the change began for each of them. */
  tasks: string[];
  /** The commit in `ref`, or null. A commit written in the note stays there. */
  commit: string | null;
}

/**
 * A task in `ref` is the task (docs/05, the task key chain). A deploy whose
 * `ref` is something else, usually its commit, may name the task in its note
 * the way a commit footer does: `Refs: <task-id>`. A note naming several tasks
 * names none: nothing says which of them the numbers belong to.
 *
 * A release name such as `release-42` has the shape of a task id, so one task on
 * the `Refs:` line wins over a `ref` that is no task of the asset's own project.
 * `prefix` is that project's; without it, a `ref` counts as a task of the
 * project the `Refs:` line names.
 *
 * A release from an imported history names its commit and no task. Its note is
 * the record as the product sent it, with a date of the past and a branch name
 * in the product's own words, and a task's check starts from its first deploy.
 */
export function deployReferences(
  change: { kind: string; ref: string | null; note: string | null },
  prefix: string | null = null,
): DeployReferences {
  if (change.kind !== 'deploy') return { task: null, tasks: [], commit: null };
  const ref = change.ref?.trim() ?? '';
  const commit = /^[0-9a-f]{7,40}$/i.test(ref) ? ref : null;
  if (change.note?.startsWith(RELEASE_NOTE_PREFIX)) return { task: null, tasks: [], commit };
  const named = new Set<string>();
  for (const [, list] of (change.note ?? '').matchAll(/\bRefs:[ \t]*([^\n]+)/gi)) {
    for (const word of list!.split(/[\s,;]+/)) {
      const id = word.replace(/\.$/, '');
      if (!isTaskId(id)) break;
      named.add(id);
    }
  }
  const noted = named.size === 1 ? [...named][0]! : null;
  const refIsTask = isTaskId(ref) && (noted === null || ref.startsWith(`${prefix ?? noted.slice(0, noted.indexOf('-'))}-`));
  if (refIsTask) named.add(ref);
  return { task: refIsTask ? ref : noted, tasks: [...named], commit };
}
