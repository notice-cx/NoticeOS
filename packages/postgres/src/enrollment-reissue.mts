/** Gives a workspace that never got its first owner a fresh enrollment after
 * the old one expired. An operator command, never a customer route.
 *
 * It logs in as the schema owner, because the platform login may not write an
 * enrollment: a leaked platform login must not be able to move a deadline. The
 * change publishes no owner, membership or grant. The new enrollment still
 * needs its own emailed code, then the ordinary activation.
 */
import { Client } from 'pg';
import { releasedDefaultDocuments } from '../../../scripts/released-defaults.mjs';
import type { TaskProjectMapping } from './task-directory.mjs';

export interface PendingWorkspace {
  readonly workspaceId: string;
  readonly slug: string;
  readonly displayName: string;
  /** Lower case, as the enrollment stores it. */
  readonly intendedEmail: string;
  readonly project: Omit<TaskProjectMapping, 'workspaceId'>;
}
export class EnrollmentReissueRefused extends Error {
  override name = 'EnrollmentReissueRefused';
}

const LOGIN = 'The noticeos_owner database login on standard input was refused. Nothing was changed.';
const MISMATCH = 'No waiting workspace matches this plan. Check its workspace ID, address, name, email and Ntasks project. Nothing was changed.';
const VALID = 'This enrollment is still valid. Use recover to get its ID. Nothing was changed.';
const SETTINGS = 'The starting settings of this workspace could not be brought up to this release. Nothing was changed.';

export async function reissueOwnerEnrollment(ownerConnectionString: string, expected: PendingWorkspace): Promise<{
  readonly workspaceId: string; readonly enrollmentId: string;
}> {
  const { workspaceId, project } = expected;
  const client = new Client({ connectionString: ownerConnectionString, application_name: 'noticeos-reissue-enrollment',
    connectionTimeoutMillis: 5000, statement_timeout: 5000, lock_timeout: 5000, query_timeout: 6000 });
  client.on('error', () => undefined);
  try {
    try { await client.connect(); } catch { throw new EnrollmentReissueRefused(LOGIN); }
    const role = (await client.query(`SELECT session_user='noticeos_owner' AND current_user='noticeos_owner'
      AND NOT (rolsuper OR rolbypassrls) AS expected FROM pg_catalog.pg_roles WHERE rolname=current_user`)).rows[0];
    if (role?.expected !== true) throw new EnrollmentReissueRefused(LOGIN);

    await client.query('BEGIN');
    // Organization, workspace, enrollment, project: the order sign-in and
    // activation lock in. A second reissue waits here, then finds a valid
    // enrollment and is refused.
    await client.query('SELECT 1 FROM noticeos_identity.auth_organization WHERE id=$1 FOR UPDATE', [workspaceId]);
    await client.query("SELECT set_config('noticeos.workspace_id',$1,true)", [workspaceId]);
    const workspace = await client.query(`SELECT 1 FROM noticeos.workspaces
      WHERE workspace_id=$1 AND slug=$2 AND display_name=$3 AND status='provisioning' FOR UPDATE`,
    [workspaceId, expected.slug, expected.displayName]);
    const enrollment = (await client.query(`SELECT id, expires_at<=clock_timestamp() AS expired
      FROM noticeos_identity.platform_enrollment
      WHERE workspace_id=$1 AND email=$2 AND revoked_at IS NULL AND activated_at IS NULL FOR UPDATE`,
    [workspaceId, expected.intendedEmail])).rows[0];
    const reserved = await client.query(`SELECT 1 FROM noticeos_platform.task_project_directory
      WHERE workspace_id=$1 AND project_id=$2 AND executor_ref=$3 AND credential_ref=$4 AND database_key=$5
        AND revoked_at IS NULL FOR UPDATE`,
    [workspaceId, project.projectId, project.executorRef, project.credentialRef, project.databaseKey]);
    const authority = (await client.query(`SELECT
      EXISTS(SELECT 1 FROM noticeos_identity.auth_member WHERE organization_id=$1)
      OR EXISTS(SELECT 1 FROM noticeos_identity.auth_invitation WHERE organization_id=$1)
      OR EXISTS(SELECT 1 FROM noticeos_platform.workspace_service_grants WHERE workspace_id=$1) AS present`, [workspaceId])).rows[0];
    if (workspace.rowCount !== 1 || !enrollment || reserved.rowCount !== 1 || authority?.present !== false) {
      throw new EnrollmentReissueRefused(MISMATCH);
    }
    if (enrollment.expired !== true) throw new EnrollmentReissueRefused(VALID);

    await refreshStartingSettings(client, workspaceId);
    // The old row stays, with the time it was revoked, as the record.
    await client.query('UPDATE noticeos_identity.platform_enrollment SET revoked_at=clock_timestamp() WHERE id=$1', [enrollment.id]);
    const issued = (await client.query(`INSERT INTO noticeos_identity.platform_enrollment(workspace_id,email,expires_at)
      VALUES ($1,$2,clock_timestamp()+interval '6 days') RETURNING id`, [workspaceId, expected.intendedEmail])).rows[0];
    await client.query('COMMIT');
    return Object.freeze({ workspaceId, enrollmentId: String(issued.id) });
  } finally {
    // Ending the session rolls back a transaction that did not commit.
    await client.end().catch(() => undefined);
  }
}

/** Activation accepts a workspace only with the starting settings of the
 * running release, and the app can be updated while an enrollment waits. Only
 * settings nobody has changed since preparation are replaced. The database's
 * own activation check then has the last word.
 */
async function refreshStartingSettings(client: Client, workspaceId: string): Promise<void> {
  const documents = releasedDefaultDocuments();
  try {
    for (const { key, file, body } of documents) {
      await client.query(`WITH seeded AS (
          INSERT INTO noticeos.config_documents(workspace_id,document_key,body,version,updated_at,updated_by)
          VALUES ($1,$2,$3::json,1,clock_timestamp(),'platform-provisioning')
          ON CONFLICT (workspace_id,document_key) DO NOTHING RETURNING updated_at)
        INSERT INTO noticeos.config_changes(workspace_id,document_key,ops,reason,actor,version_before,version_after,changed_at)
        SELECT $1,$2,jsonb_build_array(jsonb_build_object('kind','document-seed','file',$4::text)),
          'Initial product defaults','platform-provisioning',0,1,updated_at FROM seeded`, [workspaceId, key, body, file]);
      await client.query(`UPDATE noticeos.config_documents SET body=$3::json
        WHERE workspace_id=$1 AND document_key=$2 AND version=1 AND updated_by='platform-provisioning'
          AND body::jsonb<>$3::jsonb`, [workspaceId, key, body]);
    }
    await client.query('SELECT noticeos_platform.assert_initial_defaults($1::uuid,$2::jsonb)', [workspaceId, JSON.stringify(documents)]);
  } catch { throw new EnrollmentReissueRefused(SETTINGS); }
}
