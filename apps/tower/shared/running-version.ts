import type { SourceVersion } from './source-version';

/** The version the server runs, and when this installation first started it. */
export interface RunningVersion extends SourceVersion {
  /** Null when the installation could not record the time. */
  since: string | null;
}

/** GET /api/version. A null version is a run without a known one, such as a
 * development copy. */
export interface VersionPayload {
  version: RunningVersion | null;
}
