-- The workspaces a customer scheduler works for, read from the store.
-- Additive: no table, row or existing privilege changes, and the standalone
-- scheduler never calls it.
--
-- A separate schema keeps noticeos_service_grant's access to noticeos_platform
-- at the one exact lookup (resolve_workspace_service), which every released
-- application checks before it uses that login.
CREATE SCHEMA noticeos_schedule;
REVOKE ALL ON SCHEMA noticeos_schedule FROM PUBLIC;

-- One row per active workspace: its newest unrevoked, unexpired grant whose
-- only action is workflows.run, the grant its scheduler runs under. A grant
-- with any further action belongs to another service and is never listed.
-- These are identifiers, not authority: admission resolves the pair again
-- through resolve_workspace_service before any job starts.
CREATE FUNCTION noticeos_schedule.active_services()
RETURNS TABLE(workspace_id uuid, service_id uuid)
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,pg_temp
AS $$
  SELECT DISTINCT ON (g.workspace_id) g.workspace_id, g.service_id
  FROM noticeos_platform.workspace_service_grants g
  JOIN noticeos.workspaces w ON w.workspace_id=g.workspace_id
  WHERE w.status='active' AND g.revoked_at IS NULL AND g.expires_at>pg_catalog.clock_timestamp()
    AND g.actions=ARRAY['workflows.run']::text[]
  ORDER BY g.workspace_id, g.created_at DESC, g.service_id
$$;
REVOKE ALL ON FUNCTION noticeos_schedule.active_services() FROM PUBLIC;
GRANT USAGE ON SCHEMA noticeos_schedule TO noticeos_service_grant;
GRANT EXECUTE ON FUNCTION noticeos_schedule.active_services() TO noticeos_service_grant;
