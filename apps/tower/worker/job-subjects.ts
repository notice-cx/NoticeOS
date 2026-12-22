import { createHash } from "node:crypto";
import { customerArchives, customerJobSubject, type CustomerArchive } from "../../../scripts/customer-collection.mjs";

/** The site, and for an archive the report, one customer-server run was for. */
export interface JobSubject {
  asset: string;
  archive?: CustomerArchive;
}

/** A customer-server run is named by a hash of its subject: every subject the
 * listed sites can have, by that hash. */
export function jobSubjects(assets: readonly string[]): Map<string, JobSubject> {
  const subjects = new Map<string, JobSubject>();
  const add = (subject: JobSubject) =>
    subjects.set(createHash("sha256").update(customerJobSubject(subject.asset, subject.archive)).digest("hex"), subject);
  for (const asset of assets) {
    add({ asset });
    for (const archive of customerArchives()) add({ asset, archive });
  }
  return subjects;
}
