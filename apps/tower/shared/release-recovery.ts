import type { ChangeSuspension, RecordedRelease, RecoveryCase, RecoveryEvent, RecoveryStatus, RecoveryStep } from "@noticeos/contract/release-recovery";

/** One release somebody has to act on, or the live one once settled. `action` and
 * `kind` are null until the first check says what the release changed. */
export interface RecoveryItem {
  release: RecordedRelease;
  previous: RecordedRelease | null;
  action: string | null;
  kind: RecoveryCase["kind"] | null;
  /** The newest check, which the next one starts from. */
  check: Extract<RecoveryEvent, { type: "check" }> | null;
  status: RecoveryStatus;
}

export interface ReleaseRecoveryView {
  /** Version of the saved record; 0 when nothing was saved. */
  version: number;
  /** The release a check is recorded on, and the one before it. */
  latest: RecordedRelease | null;
  previous: RecordedRelease | null;
  /** Most urgent first. */
  items: RecoveryItem[];
  /** Read it with `changeSuspended`, which holds every change when it is unknown. */
  suspension: ChangeSuspension;
  mayPublish: false;
}

export interface RecoveryWrite {
  createdAt: string;
  expect: number;
  release: number;
  /** Sent with the first check of a release only. */
  subject?: Pick<RecoveryCase, "action" | "kind">;
  step: RecoveryStep;
}
