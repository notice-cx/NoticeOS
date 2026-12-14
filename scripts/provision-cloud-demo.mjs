// An operator can inspect and pipe the shared-host SQL into psql. This
// command never chooses a database or opens a connection on its own.
import { DEMO_ASSETS } from './demo-scenario.mjs';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const assets = DEMO_ASSETS.filter(asset => !asset.isOs).map(({ id, name }) => ({ id, name }));

function transaction(demo, check) {
  if (typeof demo !== 'string' || !uuid.test(demo)) throw new Error('Specify a new demo UUID.');
  const values = JSON.stringify(assets).replaceAll("'", "''");
  return `BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL row_security = off;
SET LOCAL standard_conforming_strings = on;
SET LOCAL search_path = pg_catalog, pg_temp;
LOCK TABLE noticeos.workspaces IN SHARE ROW EXCLUSIVE MODE;
DO $check$
BEGIN
  IF NOT (${check}) THEN
    RAISE EXCEPTION 'Unexpected Notice workspace or incomplete enrollment';
  END IF;
END
$check$;
SET LOCAL noticeos.workspace_id = '${demo}';
INSERT INTO noticeos.workspaces(workspace_id,slug,display_name,status)
  VALUES ('${demo}','demo','Notice demo','active');
INSERT INTO noticeos_identity.auth_organization(id,name,slug,created_at)
  VALUES ('${demo}','Notice demo','demo',now());
INSERT INTO noticeos.assets(workspace_id,asset_id,display_name,status,list_position)
  SELECT '${demo}', item->>'id', item->>'name', 'live', position
  FROM jsonb_array_elements('${values}'::jsonb) WITH ORDINALITY AS a(item,position);
COMMIT;
`;
}

// Only the initializer for a new, empty installation takes this path.
export function seedFreshPreview(session, demo) {
  session.run(transaction(demo, `NOT EXISTS (SELECT FROM noticeos.workspaces)
    AND NOT EXISTS (SELECT FROM noticeos_identity.auth_user)
    AND NOT EXISTS (SELECT FROM noticeos_identity.workspace_address_claims)`));
}

export function sharedDemoSQL(owner, demo) {
  if (typeof owner !== 'string' || !uuid.test(owner) || owner === demo) throw new Error('Specify a separate owner workspace UUID.');
  return transaction(demo, `(SELECT count(*) FROM noticeos.workspaces) = 1
    AND EXISTS (
      SELECT FROM noticeos.workspaces w
      JOIN noticeos_identity.auth_member m ON m.organization_id=w.workspace_id AND m.role='owner'
      JOIN noticeos_identity.auth_user u ON u.id=m.user_id AND u.email_verified
      WHERE w.workspace_id='${owner}' AND w.status='active' AND w.slug <> 'demo'
        AND NOT EXISTS (SELECT FROM noticeos_identity.platform_enrollment e
          WHERE e.workspace_id=w.workspace_id AND e.revoked_at IS NULL AND e.verified_at IS NULL)
      FOR SHARE OF m,u)`);
}

if (import.meta.main) {
  if (process.argv.length !== 6 || process.argv[2] !== '--owner' || process.argv[4] !== '--demo') {
    throw new Error('Usage: node scripts/provision-cloud-demo.mjs --owner UUID --demo UUID');
  }
  process.stdout.write(sharedDemoSQL(process.argv[3], process.argv[5]));
}
